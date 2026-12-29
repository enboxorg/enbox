import type { DerivedPrivateJwk } from '../../src/utils/hd-key.js';
import type { DidResolver } from '@enbox/dids';
import type { EncryptionInput } from '../../src/interfaces/records-write.js';
import type { EventLog } from '../../src/types/subscriptions.js';
import type { DataStore, MessageStore, ModuleDefinition, ModuleRuleSet, ModulesConfigureMessage, RecordsQueryReplyEntry, RecordsReadMessageOptions, RecordsReadReply, RecordsWriteMessage, ResumableTaskStore } from '../../src/index.js';

import emailModuleDefinition from '../vectors/module-definitions/email.json' with { type: 'json' };
import friendRoleModuleDefinition from '../vectors/module-definitions/friend-role.json' with { type: 'json' };
import minimalModuleDefinition from '../vectors/module-definitions/minimal.json' with { type: 'json' };
import nestedModule from '../vectors/module-definitions/nested.json' with { type: 'json' };
import sinon from 'sinon';
import socialMediaModuleDefinition from '../vectors/module-definitions/social-media.json' with { type: 'json' };
import threadRoleModuleDefinition from '../vectors/module-definitions/thread-role.json' with { type: 'json' };

import { ArrayUtility } from '../utils/array.js';
import { authenticate } from '../../src/core/auth.js';
import { Encoder } from '../../src/utils/encoder.js';
import { ENCRYPTION_CONTROL_AUDIENCE_PATH } from '../../src/core/constants.js';
import { EncryptionControlDeliveryRecipientAuthority } from '../../src/types/encryption-types.js';
import { KeyDerivationScheme } from '../../src/utils/hd-key.js';
import { Message } from '../../src/core/message.js';
import { ModuleAuthorization } from '../../src/core/module-authorization.js';
import { RecordsReadHandler } from '../../src/handlers/records-read.js';
import { RecordsReadReplicationSupport } from '../../src/core/records-read-replication-support.js';
import { resolveModuleContextRoles } from '../../src/index.js';
import { resolveModuleGraph } from '../../src/core/module-graph.js';
import { TestDataGenerator } from '../utils/test-data-generator.js';
import { TestEventLog } from '../test-event-stream.js';
import { TestStores } from '../test-stores.js';
import { TestStubGenerator } from '../utils/test-stub-generator.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { ContentEncryptionAlgorithm, Encryption, KeyAgreementAlgorithm } from '../../src/utils/encryption.js';
import { createAudienceControlWrite, createDeliveryControlWrite, installEncryptedModule, processControlWrite } from '../utils/encryption-control-test-utils.js';
import {
  createPublicAudienceDwnHelpers,
  NOTESD_PUBLIC_AUDIENCE_MODULE_URI,
  setupNotesdPublicAudienceNotebook,
} from '../utils/public-audience-test-helpers.js';
import { DataStoreLevel, MessageStoreLevel } from '../../src/store/level.js';
import { DataStream, DateSort, Dwn, Jws, Modules, ModulesConfigure, ModulesQuery, Records, RecordsDelete, RecordsRead , RecordsWrite } from '../../src/index.js';
import { DidKey, UniversalResolver } from '@enbox/dids';
import { DwnConstant, PermissionsModule, Time } from '../../src/index.js';
import { DwnError, DwnErrorCode } from '../../src/core/dwn-error.js';
import { DwnInterfaceName, DwnMethodName } from '../../src/index.js';

import { createTestValidationStateReader } from '../utils/test-validation-state-reader.js';

export function testRecordsReadHandler(): void {
  describe('RecordsReadHandler.handle()', () => {
    let didResolver: DidResolver;
    let messageStore: MessageStore;
    let dataStore: DataStore;
    let resumableTaskStore: ResumableTaskStore;
    let eventLog: EventLog;
    let dwn: Dwn;

    beforeEach(() => {
      sinon.restore(); // wipe all previous stubs/spies/mocks/fakes
    });

    describe('functional tests', () => {

      // important to follow the `before` and `after` pattern to initialize and clean the stores in tests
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
        // clean up before each test rather than after so that a test does not depend on other tests to do the clean up
        await messageStore.clear();
        await dataStore.clear();
        await resumableTaskStore.clear();
      });

      afterAll(async () => {
        await dwn.close();
      });

      it('should allow tenant to RecordsRead their own record', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        await TestDataGenerator.installDefaultTestModule(dwn, alice);

        // insert data
        const { message, dataStream, dataBytes } = await TestDataGenerator.generateRecordsWrite({ author: alice });
        const writeReply = await dwn.processMessage(alice.did, message, { dataStream });
        expect(writeReply.status.code).toBe(202);

        // testing RecordsRead
        const recordsRead = await RecordsRead.create({
          filter: {
            recordId: message.recordId,
          },
          signer: Jws.createSigner(alice)
        });

        const readReply = await dwn.processMessage(alice.did, recordsRead.message);
        expect(readReply.status.code).toBe(200);
        expect(readReply.entry!.recordsWrite).toBeDefined();
        expect(readReply.entry!.recordsWrite?.authorization).toEqual(message.authorization);
        expect(readReply.entry!.recordsWrite?.descriptor).toEqual(message.descriptor);

        const dataFetched = await DataStream.toBytes(readReply.entry!.data!);
        expect(ArrayUtility.byteArraysEqual(dataFetched, dataBytes!)).toBe(true);

        const unsupportedSupportRead = await RecordsRead.create({
          filter                    : { recordId: message.recordId },
          includeReplicationSupport : true,
          signer                    : Jws.createSigner(alice),
        });
        const unsupportedSupportReply = await dwn.processMessage(alice.did, unsupportedSupportRead.message);
        expect(unsupportedSupportReply.status.code).toBe(400);
        expect(unsupportedSupportReply.status.detail)
          .toContain(DwnErrorCode.RecordsReadReplicationSupportUnsupported);
      });

      it('should not allow non-tenant to RecordsRead a record', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        await TestDataGenerator.installDefaultTestModule(dwn, alice);

        // insert data
        const { message, dataStream } = await TestDataGenerator.generateRecordsWrite({ author: alice });
        const writeReply = await dwn.processMessage(alice.did, message, { dataStream });
        expect(writeReply.status.code).toBe(202);

        // testing RecordsRead
        const bob = await TestDataGenerator.generateDidKeyPersona();

        const recordsRead = await RecordsRead.create({
          filter: {
            recordId: message.recordId,
          },
          signer: Jws.createSigner(bob)
        });

        const readReply = await dwn.processMessage(alice.did, recordsRead.message);
        expect(readReply.status.code).toBe(401);
      });

      it('should allow authenticated exact-record reads of audience control records', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        const bob = await TestDataGenerator.generateDidKeyPersona();

        const moduleDefinition: ModuleDefinition = {
          module    : 'http://encryption-control-read-audience.xyz',
          published : false,
          types     : {
            member: { schema: 'http://member-schema', dataFormats: ['application/json'] },
          },
          structure: {
            member: { $role: true },
          },
        };
        const encryptedDefinition = await installEncryptedModule(dwn, alice, moduleDefinition);
        const audience = await createAudienceControlWrite({
          author      : alice,
          module      : moduleDefinition.module,
          rolePath    : 'member',
          roleRuleSet : encryptedDefinition.structure.member as ModuleRuleSet,
        });
        await processControlWrite(dwn, alice.did, audience);

        const recordsRead = await RecordsRead.create({
          filter : { recordId: audience.recordsWrite.message.recordId },
          signer : Jws.createSigner(bob),
        });
        const readReply = await dwn.processMessage(alice.did, recordsRead.message);
        expect(readReply.status.code).toBe(200);
        expect(readReply.entry?.recordsWrite?.recordId).toBe(audience.recordsWrite.message.recordId);

        const anonymousRead = await RecordsRead.create({
          filter: { recordId: audience.recordsWrite.message.recordId },
        });
        const anonymousReply = await dwn.processMessage(alice.did, anonymousRead.message);
        expect(anonymousReply.status.code).toBe(401);

        const replicationRead = await RecordsRead.create({
          filter                    : { recordId: audience.recordsWrite.message.recordId },
          includeReplicationSupport : true,
          moduleRole                : 'member',
          signer                    : Jws.createSigner(bob),
        });
        const replicationReply = await dwn.processMessage(alice.did, replicationRead.message);
        expect(replicationReply.status.code).toBe(400);
        expect(replicationReply.status.detail).toContain(DwnErrorCode.RecordsReadReplicationSupportUnsupported);
      });

      it('should include a root-level role proof for a record authored by another member', async () => {
        const owner = await TestDataGenerator.generateDidKeyPersona();
        const author = await TestDataGenerator.generateDidKeyPersona();
        const reader = await TestDataGenerator.generateDidKeyPersona();
        const deleter = await TestDataGenerator.generateDidKeyPersona();
        const module = `http://multi-member-bootstrap-${crypto.randomUUID()}.xyz`;
        const definition: ModuleDefinition = {
          module,
          published : true,
          types     : { admin: {}, thread: {}, participant: {}, chat: {} },
          structure : {
            admin: {
              $role    : true,
              $actions : [{ role: 'admin', can: ['read', 'co-delete'] }],
            },
            thread: {
              participant: {
                $role    : true,
                $actions : [{ role: 'thread/participant', can: ['read', 'create', 'co-delete'] }],
              },
              chat: {
                $actions: [
                  { role: 'admin', can: ['create', 'read'] },
                  { role: 'thread/participant', can: ['create', 'read', 'co-update', 'co-delete'] },
                ],
              },
            },
          },
        };
        const configure = await ModulesConfigure.create({
          definition,
          signer: Jws.createSigner(owner),
        });
        expect((await dwn.processMessage(owner.did, configure.message)).status.code).toBe(202);

        const threadTimestamp = Time.createOffsetTimestamp({ seconds: -30 });
        const threadData = Encoder.stringToBytes('thread');
        const thread = await RecordsWrite.create({
          dateCreated      : threadTimestamp,
          data             : threadData,
          dataFormat       : 'text/plain',
          messageTimestamp : threadTimestamp,
          module,
          modulePath       : 'thread',
          signer           : Jws.createSigner(owner),
        });
        expect((await dwn.processMessage(owner.did, thread.message, {
          dataStream: DataStream.fromBytes(threadData),
        })).status.code).toBe(202);
        const roleData = Encoder.stringToBytes('participant');
        const roleTimestamp = Time.createOffsetTimestamp({ seconds: -5 });
        const createRole = (recipient: typeof author): Promise<RecordsWrite> => RecordsWrite.create({
          dateCreated      : roleTimestamp,
          data             : roleData,
          dataFormat       : 'text/plain',
          messageTimestamp : roleTimestamp,
          parentContextId  : thread.message.contextId,
          module,
          modulePath       : 'thread/participant',
          recipient        : recipient.did,
          signer           : Jws.createSigner(owner),
        });
        const authorRole = await RecordsWrite.create({
          data       : roleData,
          dataFormat : 'text/plain',
          module,
          modulePath : 'admin',
          recipient  : author.did,
          signer     : Jws.createSigner(owner),
        });
        const [readerRole, deleterRole] = await Promise.all([createRole(reader), createRole(deleter)]);
        for (const role of [authorRole, readerRole, deleterRole]) {
          expect((await dwn.processMessage(owner.did, role.message, {
            dataStream: DataStream.fromBytes(roleData),
          })).status.code).toBe(202);
        }

        const chatData = new Uint8Array(DwnConstant.maxDataSizeAllowedToBeEncoded + 1).fill(1);
        const chatTimestamp = Time.createOffsetTimestamp({ seconds: -10 });
        const chat = await RecordsWrite.create({
          dateCreated      : chatTimestamp,
          data             : chatData,
          dataFormat       : 'text/plain',
          messageTimestamp : chatTimestamp,
          parentContextId  : thread.message.contextId,
          module,
          modulePath       : 'thread/chat',
          moduleRole       : 'admin',
          signer           : Jws.createSigner(author),
        });
        expect((await dwn.processMessage(owner.did, chat.message, {
          dataStream: DataStream.fromBytes(chatData),
        })).status.code).toBe(202);
        const chatUpdate = await RecordsWrite.createFrom({
          data                : chatData,
          moduleRole          : 'thread/participant',
          recordsWriteMessage : chat.message,
          signer              : Jws.createSigner(reader),
        });
        expect((await dwn.processMessage(owner.did, chatUpdate.message, {
          dataStream: DataStream.fromBytes(chatData),
        })).status.code).toBe(202);

        const revokeAuthor = await RecordsDelete.create({
          moduleRole : 'admin',
          recordId   : authorRole.message.recordId,
          signer     : Jws.createSigner(author),
        });
        expect((await dwn.processMessage(owner.did, revokeAuthor.message)).status.code).toBe(202);

        const read = await RecordsRead.create({
          filter                    : { recordId: chat.message.recordId },
          includeReplicationSupport : true,
          moduleRole                : 'thread/participant',
          signer                    : Jws.createSigner(reader),
        });
        const reply = await dwn.processMessage(owner.did, read.message) as RecordsReadReply;

        expect(reply.status.code).toBe(200);
        expect(reply.roleRecordId).toBe(readerRole.message.recordId);
        const roleEntries = reply.support!.filter(({ message }): boolean =>
          (message.descriptor as { modulePath?: string }).modulePath === 'thread/participant');
        expect(roleEntries.map(({ message }): string => (message as RecordsWriteMessage).recordId)).toEqual([
          readerRole.message.recordId,
        ]);
        const authorRoleEntries = reply.support!.filter(({ message }): boolean =>
          (message.descriptor as { modulePath?: string }).modulePath === 'admin');
        expect(authorRoleEntries.map(({ message }): string => (message as RecordsWriteMessage).recordId)).toEqual([
          authorRole.message.recordId,
        ]);
        expect(authorRoleEntries[0].isLatestBaseState).toBe(false);
        expect(authorRoleEntries[0].encodedData).toBeUndefined();
        expect(reply.entry?.recordsWrite).toEqual(chatUpdate.message);
        expect(reply.entry?.data).toBeUndefined();

        const dataRead = sinon.spy(dataStore, 'get');
        const supportBuild = sinon.stub(RecordsReadReplicationSupport, 'build').rejects(new Error('support failed'));
        const failedReply = await dwn.processMessage(owner.did, read.message);
        expect(failedReply.status.code).toBe(400);
        expect(dataRead.notCalled).toBe(true);
        supportBuild.restore();
        dataRead.restore();

        const deleteChat = await RecordsDelete.create({
          moduleRole : 'thread/participant',
          recordId   : chat.message.recordId,
          signer     : Jws.createSigner(deleter),
        });
        expect((await dwn.processMessage(owner.did, deleteChat.message)).status.code).toBe(202);
        const deletedRead = await RecordsRead.create({
          filter                    : { recordId: chat.message.recordId },
          includeReplicationSupport : true,
          moduleRole                : 'thread/participant',
          signer                    : Jws.createSigner(reader),
        });
        const deletedReply = await dwn.processMessage(owner.did, deletedRead.message) as RecordsReadReply;

        expect(deletedReply.status.code).toBe(404);
        expect(deletedReply.roleRecordId).toBe(readerRole.message.recordId);
        expect(deletedReply.entry?.recordsDelete).toEqual(deleteChat.message);
        expect(deletedReply.entry?.initialWrite?.recordId).toBe(chat.message.recordId);
        expect('encodedData' in deletedReply.entry!.initialWrite!).toBe(false);
        expect(deletedReply.entry?.data).toBeUndefined();
        const deletedRoleEntries = deletedReply.support!.filter(({ message }): boolean =>
          (message.descriptor as { modulePath?: string }).modulePath === 'thread/participant');
        expect(deletedRoleEntries.map(({ message }): string => (message as RecordsWriteMessage).recordId)).toEqual([
          readerRole.message.recordId,
          deleterRole.message.recordId,
        ]);
        const deletedAuthorRoleEntries = deletedReply.support!.filter(({ message }): boolean =>
          (message.descriptor as { modulePath?: string }).modulePath === 'admin');
        expect(deletedAuthorRoleEntries.map(({ message }): string =>
          (message as RecordsWriteMessage).recordId)).toEqual([authorRole.message.recordId]);
        expect(deletedAuthorRoleEntries[0].isLatestBaseState).toBe(false);
        expect(deletedAuthorRoleEntries[0].encodedData).toBeUndefined();
      });

      it('should use an ancestor role proof instead of a newer same-scope assignment', async () => {
        const owner = await TestDataGenerator.generateDidKeyPersona();
        const author = await TestDataGenerator.generateDidKeyPersona();
        const reader = await TestDataGenerator.generateDidKeyPersona();
        const module = `http://nested-author-role-${crypto.randomUUID()}.xyz`;
        const definition: ModuleDefinition = {
          module,
          published : true,
          types     : { thread: {}, participant: {}, viewer: {}, message: {} },
          structure : {
            thread: {
              participant: {
                $role   : true,
                message : {
                  $actions: [
                    { role: 'thread/participant', can: ['create', 'read'] },
                    { role: 'thread/viewer', can: ['read'] },
                  ],
                },
              },
              viewer: { $role: true },
            },
          },
        };
        const configure = await ModulesConfigure.create({ definition, signer: Jws.createSigner(owner) });
        expect((await dwn.processMessage(owner.did, configure.message)).status.code).toBe(202);

        const data = Encoder.stringToBytes('record');
        const threadTimestamp = Time.createOffsetTimestamp({ seconds: -30 });
        const thread = await RecordsWrite.create({
          data             : data,
          dataFormat       : 'text/plain',
          dateCreated      : threadTimestamp,
          messageTimestamp : threadTimestamp,
          module,
          modulePath       : 'thread',
          signer           : Jws.createSigner(owner),
        });
        expect((await dwn.processMessage(owner.did, thread.message, {
          dataStream: DataStream.fromBytes(data),
        })).status.code).toBe(202);
        const createRole = (
          modulePath: string,
          recipient: typeof author,
          messageTimestamp: string,
        ): Promise<RecordsWrite> =>
          RecordsWrite.create({
            data            : data,
            dataFormat      : 'text/plain',
            dateCreated     : messageTimestamp,
            messageTimestamp,
            parentContextId : thread.message.contextId,
            module,
            modulePath,
            recipient       : recipient.did,
            signer          : Jws.createSigner(owner),
          });
        const initialRoleTimestamp = Time.createOffsetTimestamp({ seconds: -20 });
        const [authorRole, readerRole] = await Promise.all([
          createRole('thread/participant', author, initialRoleTimestamp),
          createRole('thread/viewer', reader, initialRoleTimestamp),
        ]);
        for (const role of [authorRole, readerRole]) {
          expect((await dwn.processMessage(owner.did, role.message, {
            dataStream: DataStream.fromBytes(data),
          })).status.code).toBe(202);
        }
        const messageTimestamp = Time.createOffsetTimestamp({ seconds: -15 });
        const message = await RecordsWrite.create({
          data            : data,
          dataFormat      : 'text/plain',
          dateCreated     : messageTimestamp,
          messageTimestamp,
          parentContextId : authorRole.message.contextId,
          module,
          modulePath      : 'thread/participant/message',
          moduleRole      : 'thread/participant',
          signer          : Jws.createSigner(author),
        });
        expect((await dwn.processMessage(owner.did, message.message, {
          dataStream: DataStream.fromBytes(data),
        })).status.code).toBe(202);
        const revokeAuthorRole = await RecordsDelete.create({
          messageTimestamp : Time.createOffsetTimestamp({ seconds: -12 }),
          recordId         : authorRole.message.recordId,
          signer           : Jws.createSigner(owner),
        });
        expect((await dwn.processMessage(owner.did, revokeAuthorRole.message)).status.code).toBe(202);
        const newerAuthorRole = await createRole(
          'thread/participant',
          author,
          Time.createOffsetTimestamp({ seconds: -10 }),
        );
        const newerAuthorRoleReply = await dwn.processMessage(owner.did, newerAuthorRole.message, {
          dataStream: DataStream.fromBytes(data),
        });
        expect(newerAuthorRoleReply.status).toEqual({ code: 202, detail: 'Accepted' });

        const read = await RecordsRead.create({
          filter                    : { recordId: message.message.recordId },
          includeReplicationSupport : true,
          moduleRole                : 'thread/viewer',
          signer                    : Jws.createSigner(reader),
        });
        const reply = await dwn.processMessage(owner.did, read.message) as RecordsReadReply;

        expect(reply.status.code).toBe(200);
        const authorProofs = reply.support!.filter(({ message: supportMessage }): boolean =>
          (supportMessage as RecordsWriteMessage).descriptor.modulePath === 'thread/participant' &&
          (supportMessage as RecordsWriteMessage).descriptor.recipient === author.did);
        expect(authorProofs).toHaveLength(1);
        expect((authorProofs[0].message as RecordsWriteMessage).recordId).toBe(authorRole.message.recordId);
        expect((authorProofs[0].message as RecordsWriteMessage).recordId).not.toBe(newerAuthorRole.message.recordId);
        expect(authorProofs[0].isLatestBaseState).toBe(false);
        expect(authorProofs[0].encodedData).toBeUndefined();
      });

      it('should only allow delivery control reads by the recipient or writer', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        const bob = await TestDataGenerator.generateDidKeyPersona();
        const carol = await TestDataGenerator.generateDidKeyPersona();
        const bobDelegate = await TestDataGenerator.generateDidKeyPersona();

        const moduleDefinition: ModuleDefinition = {
          module    : 'http://encryption-control-read-delivery.xyz',
          published : false,
          types     : {
            member  : { schema: 'http://member-schema', dataFormats: ['application/json'] },
            message : { schema: 'http://message-schema', dataFormats: ['application/json'] },
          },
          structure: {
            member  : { $role: true },
            message : {
              $actions: [{ role: 'member', can: ['read'] }],
            },
          },
        };
        const encryptedDefinition = await installEncryptedModule(dwn, alice, moduleDefinition);
        const roleRuleSet = encryptedDefinition.structure.member as ModuleRuleSet;
        const audience = await createAudienceControlWrite({
          author   : alice,
          module   : moduleDefinition.module,
          rolePath : 'member',
          roleRuleSet,
        });
        await processControlWrite(dwn, alice.did, audience);

        const roleRecord = await TestDataGenerator.generateRecordsWrite({
          author     : alice,
          data       : Encoder.stringToBytes('bob is a member'),
          dataFormat : 'application/json',
          module     : moduleDefinition.module,
          modulePath : 'member',
          recipient  : bob.did,
          schema     : 'http://member-schema',
        });
        expect((await dwn.processMessage(alice.did, roleRecord.message, { dataStream: roleRecord.dataStream })).status.code).toBe(202);

        const delivery = await createDeliveryControlWrite({
          author             : alice,
          keyId              : audience.keyId,
          module             : moduleDefinition.module,
          recipient          : bob.did,
          recipientAuthority : EncryptionControlDeliveryRecipientAuthority.RoleHolder,
          rolePath           : 'member',
          roleRuleSet,
        });
        await processControlWrite(dwn, alice.did, delivery);

        const bobRead = await RecordsRead.create({
          filter : { recordId: delivery.recordsWrite.message.recordId },
          signer : Jws.createSigner(bob),
        });
        const bobReply = await dwn.processMessage(alice.did, bobRead.message);
        expect(bobReply.status.code).toBe(200);
        expect(bobReply.entry?.recordsWrite?.recordId).toBe(delivery.recordsWrite.message.recordId);

        const carolRead = await RecordsRead.create({
          filter : { recordId: delivery.recordsWrite.message.recordId },
          signer : Jws.createSigner(carol),
        });
        const carolReply = await dwn.processMessage(alice.did, carolRead.message);
        expect(carolReply.status.code).toBe(401);

        const carolGrant = await TestDataGenerator.generateGrantCreate({
          author    : alice,
          grantedTo : carol,
          delegated : true,
          scope     : {
            interface : DwnInterfaceName.Records,
            method    : DwnMethodName.Read,
            module    : moduleDefinition.module,
          },
        });
        expect((await dwn.processMessage(alice.did, carolGrant.message, { dataStream: carolGrant.dataStream })).status.code).toBe(202);

        const delegatedCarolRead = await RecordsRead.create({
          delegatedGrant : carolGrant.dataEncodedMessage,
          filter         : { recordId: delivery.recordsWrite.message.recordId },
          signer         : Jws.createSigner(carol),
        });
        const delegatedCarolReply = await dwn.processMessage(alice.did, delegatedCarolRead.message);
        expect(delegatedCarolReply.status.code).toBe(401);

        const bobDelegateGrant = await TestDataGenerator.generateGrantCreate({
          author    : bob,
          grantedTo : bobDelegate,
          delegated : true,
          scope     : {
            interface  : DwnInterfaceName.Records,
            method     : DwnMethodName.Read,
            module     : moduleDefinition.module,
            modulePath : 'message',
          },
        });
        const delegatedBobRead = await RecordsRead.create({
          delegatedGrant : bobDelegateGrant.dataEncodedMessage,
          filter         : { recordId: delivery.recordsWrite.message.recordId },
          signer         : Jws.createSigner(bobDelegate),
        });
        const delegatedBobReply = await dwn.processMessage(alice.did, delegatedBobRead.message);
        expect(delegatedBobReply.status.code).toBe(200);
        expect(delegatedBobReply.entry?.recordsWrite?.recordId).toBe(delivery.recordsWrite.message.recordId);

        // A tenant grant invoked alongside the recipient's delegated grant must also cover the delivered role.
        const unrelatedBobTenantGrant = await TestDataGenerator.generateGrantCreate({
          author    : alice,
          grantedTo : bob,
          scope     : {
            interface : DwnInterfaceName.Records,
            method    : DwnMethodName.Read,
            module    : 'http://other-delivery-module.xyz',
          },
        });
        expect((await dwn.processMessage(
          alice.did, unrelatedBobTenantGrant.message, { dataStream: unrelatedBobTenantGrant.dataStream }
        )).status.code).toBe(202);

        const delegatedBobWithUnrelatedTenantGrant = await RecordsRead.create({
          delegatedGrant    : bobDelegateGrant.dataEncodedMessage,
          filter            : { recordId: delivery.recordsWrite.message.recordId },
          permissionGrantId : unrelatedBobTenantGrant.message.recordId,
          signer            : Jws.createSigner(bobDelegate),
        });
        expect((await dwn.processMessage(alice.did, delegatedBobWithUnrelatedTenantGrant.message)).status.code).toBe(401);

        const coveringBobTenantGrant = await TestDataGenerator.generateGrantCreate({
          author    : alice,
          grantedTo : bob,
          scope     : {
            interface  : DwnInterfaceName.Records,
            method     : DwnMethodName.Read,
            module     : moduleDefinition.module,
            modulePath : 'message',
          },
        });
        expect((await dwn.processMessage(
          alice.did, coveringBobTenantGrant.message, { dataStream: coveringBobTenantGrant.dataStream }
        )).status.code).toBe(202);

        const delegatedBobWithCoveringTenantGrant = await RecordsRead.create({
          delegatedGrant    : bobDelegateGrant.dataEncodedMessage,
          filter            : { recordId: delivery.recordsWrite.message.recordId },
          permissionGrantId : coveringBobTenantGrant.message.recordId,
          signer            : Jws.createSigner(bobDelegate),
        });
        const delegatedBobWithCoveringTenantGrantReply = await dwn.processMessage(alice.did, delegatedBobWithCoveringTenantGrant.message);
        expect(delegatedBobWithCoveringTenantGrantReply.status.code).toBe(200);
        expect(delegatedBobWithCoveringTenantGrantReply.entry?.recordsWrite?.recordId).toBe(delivery.recordsWrite.message.recordId);
      });

      it('should authorize delegated audience control enumeration against the grantor rather than a self-issued grant', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        const aliceDelegate = await TestDataGenerator.generateDidKeyPersona();
        const bob = await TestDataGenerator.generateDidKeyPersona();
        const bobDelegate = await TestDataGenerator.generateDidKeyPersona();
        const carol = await TestDataGenerator.generateDidKeyPersona();
        const carolDelegate = await TestDataGenerator.generateDidKeyPersona();
        const eve = await TestDataGenerator.generateDidKeyPersona();
        const eveDelegate = await TestDataGenerator.generateDidKeyPersona();

        const moduleDefinition: ModuleDefinition = {
          module    : 'http://encryption-control-read-delegated-enumeration.xyz',
          published : false,
          types     : {
            admin  : { schema: 'http://admin-schema', dataFormats: ['application/json'] },
            member : { schema: 'http://member-schema', dataFormats: ['application/json'] },
          },
          structure: {
            admin  : { $role: true },
            member : {
              $role    : true,
              $actions : [{ role: 'admin', can: ['create'] }],
            },
          },
        };
        const encryptedDefinition = await installEncryptedModule(dwn, alice, moduleDefinition);
        const audience = await createAudienceControlWrite({
          author      : alice,
          module      : moduleDefinition.module,
          rolePath    : 'member',
          roleRuleSet : encryptedDefinition.structure.member as ModuleRuleSet,
        });
        await processControlWrite(dwn, alice.did, audience);

        const adminRole = await TestDataGenerator.generateRecordsWrite({
          author     : alice,
          data       : Encoder.stringToBytes('bob is an admin'),
          dataFormat : 'application/json',
          module     : moduleDefinition.module,
          modulePath : 'admin',
          recipient  : bob.did,
          schema     : 'http://admin-schema',
        });
        expect((await dwn.processMessage(alice.did, adminRole.message, { dataStream: adminRole.dataStream })).status.code).toBe(202);

        // Eve self-issues a delegated Read grant covering the module; it must not enumerate Alice's audience records.
        const eveSelfIssuedGrant = await TestDataGenerator.generateGrantCreate({
          author    : eve,
          grantedTo : eveDelegate,
          delegated : true,
          scope     : {
            interface : DwnInterfaceName.Records,
            method    : DwnMethodName.Read,
            module    : moduleDefinition.module,
          },
        });
        const eveBroadRead = await RecordsRead.create({
          delegatedGrant : eveSelfIssuedGrant.dataEncodedMessage,
          filter         : { module: moduleDefinition.module, modulePath: ENCRYPTION_CONTROL_AUDIENCE_PATH },
          signer         : Jws.createSigner(eveDelegate),
        });
        const eveReply = await dwn.processMessage(alice.did, eveBroadRead.message);
        expect(eveReply.status.code).toBe(404);

        // Tenant delegate: narrow grant for `admin` cannot enumerate `member`, while a grant covering `member` can.
        const narrowTenantDelegateGrant = await TestDataGenerator.generateGrantCreate({
          author    : alice,
          grantedTo : aliceDelegate,
          delegated : true,
          scope     : {
            interface  : DwnInterfaceName.Records,
            method     : DwnMethodName.Read,
            module     : moduleDefinition.module,
            modulePath : 'admin',
          },
        });
        expect((await dwn.processMessage(
          alice.did, narrowTenantDelegateGrant.message, { dataStream: narrowTenantDelegateGrant.dataStream }
        )).status.code).toBe(202);

        const narrowTenantDelegateRead = await RecordsRead.create({
          delegatedGrant : narrowTenantDelegateGrant.dataEncodedMessage,
          filter         : { module: moduleDefinition.module, modulePath: ENCRYPTION_CONTROL_AUDIENCE_PATH },
          signer         : Jws.createSigner(aliceDelegate),
        });
        expect((await dwn.processMessage(alice.did, narrowTenantDelegateRead.message)).status.code).toBe(404);

        const coveringTenantDelegateGrant = await TestDataGenerator.generateGrantCreate({
          author    : alice,
          grantedTo : aliceDelegate,
          delegated : true,
          scope     : {
            interface  : DwnInterfaceName.Records,
            method     : DwnMethodName.Read,
            module     : moduleDefinition.module,
            modulePath : 'member',
          },
        });
        expect((await dwn.processMessage(
          alice.did, coveringTenantDelegateGrant.message, { dataStream: coveringTenantDelegateGrant.dataStream }
        )).status.code).toBe(202);

        const coveringTenantDelegateRead = await RecordsRead.create({
          delegatedGrant : coveringTenantDelegateGrant.dataEncodedMessage,
          filter         : { module: moduleDefinition.module, modulePath: ENCRYPTION_CONTROL_AUDIENCE_PATH },
          signer         : Jws.createSigner(aliceDelegate),
        });
        const coveringTenantDelegateReply = await dwn.processMessage(alice.did, coveringTenantDelegateRead.message);
        expect(coveringTenantDelegateReply.status.code).toBe(200);
        expect(coveringTenantDelegateReply.entry?.recordsWrite?.recordId).toBe(audience.recordsWrite.message.recordId);

        // Role-creator delegate: Bob holds `admin`, so his delegate invoking `moduleRole: 'admin'` can enumerate `member`.
        const bobDelegateGrant = await TestDataGenerator.generateGrantCreate({
          author    : bob,
          grantedTo : bobDelegate,
          delegated : true,
          scope     : {
            interface  : DwnInterfaceName.Records,
            method     : DwnMethodName.Read,
            module     : moduleDefinition.module,
            modulePath : 'member',
          },
        });
        const bobDelegateRead = await RecordsRead.create({
          delegatedGrant : bobDelegateGrant.dataEncodedMessage,
          filter         : { module: moduleDefinition.module, modulePath: ENCRYPTION_CONTROL_AUDIENCE_PATH },
          moduleRole     : 'admin',
          signer         : Jws.createSigner(bobDelegate),
        });
        const bobDelegateReply = await dwn.processMessage(alice.did, bobDelegateRead.message);
        expect(bobDelegateReply.status.code).toBe(200);
        expect(bobDelegateReply.entry?.recordsWrite?.recordId).toBe(audience.recordsWrite.message.recordId);

        // Tenant-grant grantee delegate: Carol holds a tenant Read grant and delegates to CarolDelegate.
        const carolTenantGrant = await TestDataGenerator.generateGrantCreate({
          author    : alice,
          grantedTo : carol,
          scope     : {
            interface : DwnInterfaceName.Records,
            method    : DwnMethodName.Read,
            module    : moduleDefinition.module,
          },
        });
        expect((await dwn.processMessage(
          alice.did, carolTenantGrant.message, { dataStream: carolTenantGrant.dataStream }
        )).status.code).toBe(202);

        const carolDelegateGrant = await TestDataGenerator.generateGrantCreate({
          author    : carol,
          grantedTo : carolDelegate,
          delegated : true,
          scope     : {
            interface : DwnInterfaceName.Records,
            method    : DwnMethodName.Read,
            module    : moduleDefinition.module,
          },
        });
        const carolDelegateWithoutTenantGrant = await RecordsRead.create({
          delegatedGrant : carolDelegateGrant.dataEncodedMessage,
          filter         : { module: moduleDefinition.module, modulePath: ENCRYPTION_CONTROL_AUDIENCE_PATH },
          signer         : Jws.createSigner(carolDelegate),
        });
        expect((await dwn.processMessage(alice.did, carolDelegateWithoutTenantGrant.message)).status.code).toBe(404);

        const carolDelegateWithTenantGrant = await RecordsRead.create({
          delegatedGrant    : carolDelegateGrant.dataEncodedMessage,
          filter            : { module: moduleDefinition.module, modulePath: ENCRYPTION_CONTROL_AUDIENCE_PATH },
          permissionGrantId : carolTenantGrant.message.recordId,
          signer            : Jws.createSigner(carolDelegate),
        });
        const carolDelegateReply = await dwn.processMessage(alice.did, carolDelegateWithTenantGrant.message);
        expect(carolDelegateReply.status.code).toBe(200);
        expect(carolDelegateReply.entry?.recordsWrite?.recordId).toBe(audience.recordsWrite.message.recordId);
      });

      it('should allow reading of data that is published without `authorization`', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        await TestDataGenerator.installDefaultTestModule(dwn, alice);

        // insert public data
        const { message, dataStream, dataBytes } = await TestDataGenerator.generateRecordsWrite({ author: alice, published: true });
        const writeReply = await dwn.processMessage(alice.did, message, { dataStream });
        expect(writeReply.status.code).toBe(202);

        // testing public RecordsRead
        const recordsRead = await RecordsRead.create({
          filter: {
            recordId: message.recordId
          }
        });
        expect(recordsRead.author).toBeUndefined(); // making sure no author/authorization is created

        const readReply = await dwn.processMessage(alice.did, recordsRead.message);
        expect(readReply.status.code).toBe(200);

        const dataFetched = await DataStream.toBytes(readReply.entry!.data!);
        expect(ArrayUtility.byteArraysEqual(dataFetched, dataBytes!)).toBe(true);
      });

      it('should allow an authenticated user to RecordRead data that is published', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        await TestDataGenerator.installDefaultTestModule(dwn, alice);

        // insert public data
        const { message, dataStream, dataBytes } = await TestDataGenerator.generateRecordsWrite({ author: alice, published: true });
        const writeReply = await dwn.processMessage(alice.did, message, { dataStream });
        expect(writeReply.status.code).toBe(202);

        // testing public RecordsRead
        const bob = await TestDataGenerator.generateDidKeyPersona();

        const recordsRead = await RecordsRead.create({
          filter: {
            recordId: message.recordId,
          },
          signer: Jws.createSigner(bob)
        });

        const readReply = await dwn.processMessage(alice.did, recordsRead.message);
        expect(readReply.status.code).toBe(200);

        const dataFetched = await DataStream.toBytes(readReply.entry!.data!);
        expect(ArrayUtility.byteArraysEqual(dataFetched, dataBytes!)).toBe(true);
      });

      it('should allow a non-tenant to read RecordsRead data they have received', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        const bob = await TestDataGenerator.generateDidKeyPersona();
        await TestDataGenerator.installDefaultTestModule(dwn, alice);

        // Alice inserts data with Bob as recipient
        const { message, dataStream, dataBytes } = await TestDataGenerator.generateRecordsWrite({
          author    : alice,
          recipient : bob.did,
        });
        const writeReply = await dwn.processMessage(alice.did, message, { dataStream });
        expect(writeReply.status.code).toBe(202);

        // Bob reads the data that Alice sent him
        const recordsRead = await RecordsRead.create({
          filter: {
            recordId: message.recordId,
          },
          signer: Jws.createSigner(bob)
        });

        const readReply = await dwn.processMessage(alice.did, recordsRead.message);
        expect(readReply.status.code).toBe(200);
        expect(readReply.entry!.recordsWrite).toBeDefined();
        expect(readReply.entry!.recordsWrite?.descriptor).toBeDefined();

        const dataFetched = await DataStream.toBytes(readReply.entry!.data!);
        expect(ArrayUtility.byteArraysEqual(dataFetched, dataBytes!)).toBe(true);
      });

      it('should return 400 when fetching initial write for a deleted record fails', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        await TestDataGenerator.installDefaultTestModule(dwn, alice);

        // Write a record
        const { message: writeMessage, dataStream } = await TestDataGenerator.generateRecordsWrite({ author: alice });
        const writeReply = await dwn.processMessage(alice.did, writeMessage, { dataStream });
        expect(writeReply.status.code).toBe(202);

        // Delete the record
        const recordsDelete = await RecordsDelete.create({
          signer   : Jws.createSigner(alice),
          recordId : writeMessage.recordId
        });
        const deleteReply = await dwn.processMessage(alice.did, recordsDelete.message);
        expect(deleteReply.status.code).toBe(202);

        // Stub the messageStore.query method to simulate failure in fetching initial write
        const queryStub = sinon.stub(dwn['messageStore'], 'query');
        queryStub.onFirstCall().resolves({ messages: [recordsDelete.message] });
        queryStub.onSecondCall().resolves({ messages: [] }); // Simulate no initial write found

        // Attempt to read the deleted record
        const recordsRead = await RecordsRead.create({
          filter : { recordId: writeMessage.recordId },
          signer : Jws.createSigner(alice)
        });
        const readReply = await dwn.processMessage(alice.did, recordsRead.message);

        // Verify the response
        expect(readReply.status.code).toBe(400);
        expect(readReply.status.detail).toContain(DwnErrorCode.RecordsReadInitialWriteNotFound);

        // Restore the original messageStore.query method
        queryStub.restore();
      });

      it('should return 401 when a non-author attempts to read the initial write of a deleted record', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        const bob = await TestDataGenerator.generateDidKeyPersona();
        const carol = await TestDataGenerator.generateDidKeyPersona();

        // Alice installs a module that allows anyone to write
        const moduleDefinition: ModuleDefinition = {
          published : true,
          module    : 'https://example.com/foo',
          types     : {
            foo: {}
          },
          structure: {
            foo: {
              $actions: [{
                who : 'anyone',
                can : ['create', 'delete']
              }]
            }
          }
        };

        const configureModule = await TestDataGenerator.generateModulesConfigure({
          author           : alice,
          moduleDefinition : moduleDefinition,
        });
        const configureModuleReply = await dwn.processMessage(alice.did, configureModule.message);
        expect(configureModuleReply.status.code).toBe(202);

        // Bob writes a record to Alice's DWN
        const { message: writeMessage, dataStream } = await TestDataGenerator.generateRecordsWrite({
          author     : bob,
          module     : moduleDefinition.module,
          modulePath : 'foo'
        });
        const writeReply = await dwn.processMessage(alice.did, writeMessage, { dataStream });
        expect(writeReply.status.code).toBe(202);

        // Bob deletes the record
        const recordsDelete = await RecordsDelete.create({
          signer   : Jws.createSigner(bob),
          recordId : writeMessage.recordId
        });
        const deleteReply = await dwn.processMessage(alice.did, recordsDelete.message);
        expect(deleteReply.status.code).toBe(202);

        // Carol attempts to read the deleted record
        const recordsRead = await RecordsRead.create({
          filter : { recordId: writeMessage.recordId },
          signer : Jws.createSigner(carol)
        });
        const readReply = await dwn.processMessage(alice.did, recordsRead.message);

        // Verify the response
        expect(readReply.status.code).toBe(401);
        expect(readReply.status.detail).toContain(DwnErrorCode.ModuleAuthorizationActionNotAllowed);
      });

      it('should allow a non-tenant to read RecordsRead data they have authored', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        const bob = await TestDataGenerator.generateDidKeyPersona();
        const carol = await TestDataGenerator.generateDidKeyPersona();

        // Alice installs a module that allows anyone to write foo record
        const moduleDefinition:ModuleDefinition = {
          published : true,
          module    : 'https://example.com/foo',
          types     : {
            foo: {}
          },
          structure: {
            foo: {
              $actions: [{
                who : 'anyone',
                can : ['create']
              }]
            }
          }
        };

        const configureModule = await TestDataGenerator.generateModulesConfigure({
          author           : alice,
          moduleDefinition : moduleDefinition,
        });
        const configureModuleReply = await dwn.processMessage(alice.did, configureModule.message);
        expect(configureModuleReply.status.code).toBe(202);

        // Bob writes a foo record to Alice's DWN
        const { message, dataStream, dataBytes } = await TestDataGenerator.generateRecordsWrite({
          author     : bob,
          module     : moduleDefinition.module,
          modulePath : 'foo',
        });
        const writeReply = await dwn.processMessage(alice.did, message, { dataStream });
        expect(writeReply.status.code).toBe(202);

        // Bob reads the record he sent to Alice from Alice's DWN
        const recordsRead = await RecordsRead.create({
          filter: {
            recordId: message.recordId,
          },
          signer: Jws.createSigner(bob)
        });

        const readReply = await dwn.processMessage(alice.did, recordsRead.message);
        expect(readReply.status.code).toBe(200);
        expect(readReply.entry!.recordsWrite).toBeDefined();
        expect(readReply.entry!.recordsWrite?.descriptor).toBeDefined();

        const dataFetched = await DataStream.toBytes(readReply.entry!.data!);
        expect(ArrayUtility.byteArraysEqual(dataFetched, dataBytes!)).toBe(true);

        // carol attempts to read Bob's record
        const carolRecordsRead = await RecordsRead.create({
          filter: {
            recordId: message.recordId,
          },
          signer: Jws.createSigner(carol)
        });

        const carolReadReply = await dwn.processMessage(alice.did, carolRecordsRead.message);
        expect(carolReadReply.status.code).toBe(401);
      });

      it('should include `initialWrite` property if RecordsWrite is not initial write', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        await TestDataGenerator.installDefaultTestModule(dwn, alice);
        const write = await TestDataGenerator.generateRecordsWrite({ author: alice, published: false });

        const writeReply = await dwn.processMessage(alice.did, write.message, { dataStream: write.dataStream });
        expect(writeReply.status.code).toBe(202);

        // write an update to the record
        const write2 = await RecordsWrite.createFrom({ recordsWriteMessage: write.message, published: true, signer: Jws.createSigner(alice) });
        const write2Reply = await dwn.processMessage(alice.did, write2.message);
        expect(write2Reply.status.code).toBe(202);

        // make sure result returned now has `initialWrite` property
        const querySpy = sinon.spy(messageStore, 'query');
        const messageData = await RecordsRead.create({ filter: { recordId: write.message.recordId }, signer: Jws.createSigner(alice) });
        const reply = await dwn.processMessage(alice.did, messageData.message);

        expect(reply.status.code).toBe(200);
        expect(reply.entry!.initialWrite).toBeDefined();
        expect(reply.entry!.initialWrite?.recordId).toBe(write.message.recordId);
        expect(querySpy.getCalls().some((call): boolean =>
          (call.args[1] as Array<{ entryId?: string }>).some((filter): boolean => filter.entryId === write.message.recordId)
        )).toBe(true);
      });

      it('should return a controlled error if an updated record has no initial write', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        await TestDataGenerator.installDefaultTestModule(dwn, alice);
        const write = await TestDataGenerator.generateRecordsWrite({ author: alice, published: false });

        const writeReply = await dwn.processMessage(alice.did, write.message, { dataStream: write.dataStream });
        expect(writeReply.status.code).toBe(202);

        const update = await RecordsWrite.createFrom({
          recordsWriteMessage : write.message,
          published           : true,
          signer              : Jws.createSigner(alice),
        });
        const updateReply = await dwn.processMessage(alice.did, update.message);
        expect(updateReply.status.code).toBe(202);

        await messageStore.delete(alice.did, await Message.getCid(write.message));

        const read = await RecordsRead.create({
          filter : { recordId: write.message.recordId },
          signer : Jws.createSigner(alice),
        });
        const reply = await dwn.processMessage(alice.did, read.message);

        expect(reply.status.code).toBe(500);
        expect(reply.status.detail).toContain(DwnErrorCode.RecordsWriteGetInitialWriteNotFound);
      });

      describe('module based reads', () => {
        it('should allow read with allow-anyone rule', async () => {
        // scenario: Alice writes an image to her DWN, then Bob reads the image because he is "anyone".

          const alice = await TestDataGenerator.generateDidKeyPersona();
          const bob = await TestDataGenerator.generateDidKeyPersona();

          const moduleDefinition = socialMediaModuleDefinition;

          // Install social-media module on Alice's DWN
          const modulesConfig = await TestDataGenerator.generateModulesConfigure({
            author: alice,
            moduleDefinition
          });
          const modulesConfigureReply = await dwn.processMessage(alice.did, modulesConfig.message);
          expect(modulesConfigureReply.status.code).toBe(202);

          // Alice writes image to her DWN
          const encodedImage = new TextEncoder().encode('cafe-aesthetic.jpg');
          const imageRecordsWrite = await TestDataGenerator.generateRecordsWrite({
            author     : alice,
            module     : moduleDefinition.module,
            modulePath : 'image', // this comes from `types` in module definition
            schema     : moduleDefinition.types.image.schema,
            dataFormat : 'image/jpeg',
            data       : encodedImage,
            recipient  : alice.did
          });
          const imageReply = await dwn.processMessage(alice.did, imageRecordsWrite.message, { dataStream: imageRecordsWrite.dataStream });
          expect(imageReply.status.code).toBe(202);

          // Bob (anyone) reads the image that Alice wrote
          const imageRecordsRead = await RecordsRead.create({
            filter: {
              recordId: imageRecordsWrite.message.recordId,
            },
            signer: Jws.createSigner(bob)
          });
          const imageReadReply = await dwn.processMessage(alice.did, imageRecordsRead.message);
          expect(imageReadReply.status.code).toBe(200);
        });

        it('should not allow anonymous reads when there is no allow-anyone rule', async () => {
          // scenario: Alice's writes a record to a module. An anonymous read his Alice's DWN and is rejected
          //           because there is not an allow-anyone rule.

          const alice = await TestDataGenerator.generatePersona();

          const moduleDefinition = emailModuleDefinition as ModuleDefinition;

          TestStubGenerator.stubDidResolver(didResolver, [alice]);

          const modulesConfig = await TestDataGenerator.generateModulesConfigure({
            author: alice,
            moduleDefinition
          });
          const modulesConfigureReply = await dwn.processMessage(alice.did, modulesConfig.message);
          expect(modulesConfigureReply.status.code).toBe(202);

          // Alice writes a message to the minimal module
          const recordsWrite = await TestDataGenerator.generateRecordsWrite({
            author     : alice,
            module     : moduleDefinition.module,
            modulePath : 'email',
            schema     : moduleDefinition.types.email.schema,
            dataFormat : moduleDefinition.types.email.dataFormats![0],
            data       : new TextEncoder().encode('foo')
          });
          const recordsWriteReply = await dwn.processMessage(alice.did, recordsWrite.message, { dataStream: recordsWrite.dataStream });
          expect(recordsWriteReply.status.code).toBe(202);

          // Anonymous tries and fails to read Alice's message
          const recordsRead = await RecordsRead.create({
            filter: {
              recordId: recordsWrite.message.recordId,
            }
          });
          const recordsReadReply = await dwn.processMessage(alice.did, recordsRead.message);
          expect(recordsReadReply.status.code).toBe(401);
          expect(recordsReadReply.status.detail).toContain(DwnErrorCode.ModuleAuthorizationActionNotAllowed);
        });

        describe('recipient rules', () => {
          it('should allow read with ancestor recipient rule', async () => {
            // scenario: Alice sends an email to Bob, then Bob reads the email.
            //           ImposterBob tries and fails to read the email.

            const alice = await TestDataGenerator.generateDidKeyPersona();
            const bob = await TestDataGenerator.generateDidKeyPersona();
            const imposterBob = await TestDataGenerator.generateDidKeyPersona();

            const moduleDefinition = emailModuleDefinition as ModuleDefinition;

            // Install email module on Alice's DWN
            const modulesConfig = await TestDataGenerator.generateModulesConfigure({
              author: alice,
              moduleDefinition,
            });
            const modulesConfigureReply = await dwn.processMessage(alice.did, modulesConfig.message);
            expect(modulesConfigureReply.status.code).toBe(202);

            // Alice writes an email with Bob as recipient
            const encodedEmail = new TextEncoder().encode('Dear Bob, hello!');
            const emailRecordsWrite = await TestDataGenerator.generateRecordsWrite({
              author     : alice,
              module     : moduleDefinition.module,
              modulePath : 'email', // this comes from `types` in module definition
              schema     : moduleDefinition.types.email.schema,
              dataFormat : moduleDefinition.types.email.dataFormats![0],
              data       : encodedEmail,
              recipient  : bob.did
            });
            const imageReply = await dwn.processMessage(alice.did, emailRecordsWrite.message, { dataStream: emailRecordsWrite.dataStream });
            expect(imageReply.status.code).toBe(202);

            // Bob reads Alice's email
            const bobRecordsRead = await RecordsRead.create({
              filter: {
                recordId: emailRecordsWrite.message.recordId,
              },
              signer: Jws.createSigner(bob)
            });
            const bobReadReply = await dwn.processMessage(alice.did, bobRecordsRead.message);
            expect(bobReadReply.status.code).toBe(200);

            // ImposterBob is not able to read Alice's email
            const imposterRecordsRead = await RecordsRead.create({
              filter: {
                recordId: emailRecordsWrite.message.recordId,
              },
              signer: Jws.createSigner(imposterBob)
            });
            const imposterReadReply = await dwn.processMessage(alice.did, imposterRecordsRead.message);
            expect(imposterReadReply.status.code).toBe(401);
            expect(imposterReadReply.status.detail).toContain(DwnErrorCode.ModuleAuthorizationActionNotAllowed);
          });
        });

        describe('author action rules', () => {
          it('should allow read with ancestor author rule', async () => {
            // scenario: Bob sends an email to Alice, then Bob reads the email.
            //           ImposterBob tries and fails to read the email.
            const alice = await TestDataGenerator.generateDidKeyPersona();
            const bob = await TestDataGenerator.generateDidKeyPersona();
            const imposterBob = await TestDataGenerator.generateDidKeyPersona();

            const moduleDefinition = emailModuleDefinition as ModuleDefinition;

            // Install email module on Alice's DWN
            const modulesConfig = await TestDataGenerator.generateModulesConfigure({
              author: alice,
              moduleDefinition
            });
            const modulesConfigureReply = await dwn.processMessage(alice.did, modulesConfig.message);
            expect(modulesConfigureReply.status.code).toBe(202);

            // Alice writes an email with Bob as recipient
            const encodedEmail = new TextEncoder().encode('Dear Alice, hello!');
            const emailRecordsWrite = await TestDataGenerator.generateRecordsWrite({
              author     : bob,
              module     : moduleDefinition.module,
              modulePath : 'email', // this comes from `types` in module definition
              schema     : moduleDefinition.types.email.schema,
              dataFormat : moduleDefinition.types.email.dataFormats![0],
              data       : encodedEmail,
              recipient  : alice.did
            });
            const imageReply = await dwn.processMessage(alice.did, emailRecordsWrite.message, { dataStream: emailRecordsWrite.dataStream });
            expect(imageReply.status.code).toBe(202);

            // Bob reads the email he just sent
            const bobRecordsRead = await RecordsRead.create({
              filter: {
                recordId: emailRecordsWrite.message.recordId,
              },
              signer: Jws.createSigner(bob)
            });
            const bobReadReply = await dwn.processMessage(alice.did, bobRecordsRead.message);
            expect(bobReadReply.status.code).toBe(200);

            // ImposterBob is not able to read the email
            const imposterRecordsRead = await RecordsRead.create({
              filter: {
                recordId: emailRecordsWrite.message.recordId,
              },
              signer: Jws.createSigner(imposterBob)
            });
            const imposterReadReply = await dwn.processMessage(alice.did, imposterRecordsRead.message);
            expect(imposterReadReply.status.code).toBe(401);
            expect(imposterReadReply.status.detail).toContain(DwnErrorCode.ModuleAuthorizationActionNotAllowed);
          });
        });

        describe('filter based reads', () => {
          it('should return a filter based read if there is only a single result', async () => {
            const alice = await TestDataGenerator.generateDidKeyPersona();

            const moduleDefinition = { ...nestedModule };
            const modulesConfig = await TestDataGenerator.generateModulesConfigure({
              author: alice,
              moduleDefinition
            });
            const moduleConfigReply = await dwn.processMessage(alice.did, modulesConfig.message);
            expect(moduleConfigReply.status.code).toBe(202);

            const foo1Write = await TestDataGenerator.generateRecordsWrite({
              author     : alice,
              module     : moduleDefinition.module,
              modulePath : 'foo',
              schema     : moduleDefinition.types.foo.schema,
              dataFormat : moduleDefinition.types.foo.dataFormats![0],
              data       : new TextEncoder().encode('foo'),
              recipient  : alice.did
            });
            const foo1WriteReply = await dwn.processMessage(alice.did, foo1Write.message, { dataStream: foo1Write.dataStream });
            expect(foo1WriteReply.status.code).toBe(202);

            const fooPathRead = await RecordsRead.create({
              filter: {
                module     : moduleDefinition.module,
                modulePath : 'foo',
              },
              signer: Jws.createSigner(alice),
            });

            const fooPathReply = await dwn.processMessage(alice.did, fooPathRead.message);
            expect(fooPathReply.status.code).toBe(200);
            expect(fooPathReply.entry!.recordsWrite!.recordId).toBe(foo1Write.message.recordId);
          });

          it('should return the most recently updated record when filter matches multiple results', async () => {
            const alice = await TestDataGenerator.generateDidKeyPersona();

            const moduleDefinition = { ...nestedModule };
            const modulesConfig = await TestDataGenerator.generateModulesConfigure({
              author: alice,
              moduleDefinition
            });
            const moduleConfigReply = await dwn.processMessage(alice.did, modulesConfig.message);
            expect(moduleConfigReply.status.code).toBe(202);

            const foo1Write = await TestDataGenerator.generateRecordsWrite({
              author     : alice,
              module     : moduleDefinition.module,
              modulePath : 'foo',
              schema     : moduleDefinition.types.foo.schema,
              dataFormat : moduleDefinition.types.foo.dataFormats![0],
              data       : new TextEncoder().encode('foo1'),
              recipient  : alice.did
            });
            const foo1WriteReply = await dwn.processMessage(alice.did, foo1Write.message, { dataStream: foo1Write.dataStream });
            expect(foo1WriteReply.status.code).toBe(202);

            await Time.minimalSleep();

            const foo2Write = await TestDataGenerator.generateRecordsWrite({
              author     : alice,
              module     : moduleDefinition.module,
              modulePath : 'foo',
              schema     : moduleDefinition.types.foo.schema,
              dataFormat : moduleDefinition.types.foo.dataFormats![0],
              data       : new TextEncoder().encode('foo2'),
              recipient  : alice.did
            });
            const foo2WriteReply = await dwn.processMessage(alice.did, foo2Write.message, { dataStream: foo2Write.dataStream });
            expect(foo2WriteReply.status.code).toBe(202);

            // default sort is updatedDescending, so the most recently updated record should be returned
            const fooPathRead = await RecordsRead.create({
              filter: {
                module     : moduleDefinition.module,
                modulePath : 'foo',
              },
              signer: Jws.createSigner(alice),
            });
            const fooPathReply = await dwn.processMessage(alice.did, fooPathRead.message);
            expect(fooPathReply.status.code).toBe(200);
            expect(fooPathReply.entry!.recordsWrite!.recordId).toBe(foo2Write.message.recordId);
          });

          it('should return the oldest record when `dateSort` is `CreatedAscending` and filter matches multiple results', async () => {
            const alice = await TestDataGenerator.generateDidKeyPersona();

            const moduleDefinition = { ...nestedModule };
            const modulesConfig = await TestDataGenerator.generateModulesConfigure({
              author: alice,
              moduleDefinition
            });
            const moduleConfigReply = await dwn.processMessage(alice.did, modulesConfig.message);
            expect(moduleConfigReply.status.code).toBe(202);

            const foo1Write = await TestDataGenerator.generateRecordsWrite({
              author     : alice,
              module     : moduleDefinition.module,
              modulePath : 'foo',
              schema     : moduleDefinition.types.foo.schema,
              dataFormat : moduleDefinition.types.foo.dataFormats![0],
              data       : new TextEncoder().encode('foo1'),
              recipient  : alice.did
            });
            const foo1WriteReply = await dwn.processMessage(alice.did, foo1Write.message, { dataStream: foo1Write.dataStream });
            expect(foo1WriteReply.status.code).toBe(202);

            await Time.minimalSleep();

            const foo2Write = await TestDataGenerator.generateRecordsWrite({
              author     : alice,
              module     : moduleDefinition.module,
              modulePath : 'foo',
              schema     : moduleDefinition.types.foo.schema,
              dataFormat : moduleDefinition.types.foo.dataFormats![0],
              data       : new TextEncoder().encode('foo2'),
              recipient  : alice.did
            });
            const foo2WriteReply = await dwn.processMessage(alice.did, foo2Write.message, { dataStream: foo2Write.dataStream });
            expect(foo2WriteReply.status.code).toBe(202);

            // with createdAscending sort, the oldest record should be returned
            const fooPathRead = await RecordsRead.create({
              filter: {
                module     : moduleDefinition.module,
                modulePath : 'foo',
              },
              dateSort : DateSort.CreatedAscending,
              signer   : Jws.createSigner(alice),
            });
            const fooPathReply = await dwn.processMessage(alice.did, fooPathRead.message);
            expect(fooPathReply.status.code).toBe(200);
            expect(fooPathReply.entry!.recordsWrite!.recordId).toBe(foo1Write.message.recordId);
          });

          it('should return the newest record when `dateSort` is `CreatedDescending` and filter matches multiple results', async () => {
            const alice = await TestDataGenerator.generateDidKeyPersona();

            const moduleDefinition = { ...nestedModule };
            const modulesConfig = await TestDataGenerator.generateModulesConfigure({
              author: alice,
              moduleDefinition
            });
            const moduleConfigReply = await dwn.processMessage(alice.did, modulesConfig.message);
            expect(moduleConfigReply.status.code).toBe(202);

            const foo1Write = await TestDataGenerator.generateRecordsWrite({
              author     : alice,
              module     : moduleDefinition.module,
              modulePath : 'foo',
              schema     : moduleDefinition.types.foo.schema,
              dataFormat : moduleDefinition.types.foo.dataFormats![0],
              data       : new TextEncoder().encode('foo1'),
              recipient  : alice.did
            });
            const foo1WriteReply = await dwn.processMessage(alice.did, foo1Write.message, { dataStream: foo1Write.dataStream });
            expect(foo1WriteReply.status.code).toBe(202);

            await Time.minimalSleep();

            const foo2Write = await TestDataGenerator.generateRecordsWrite({
              author     : alice,
              module     : moduleDefinition.module,
              modulePath : 'foo',
              schema     : moduleDefinition.types.foo.schema,
              dataFormat : moduleDefinition.types.foo.dataFormats![0],
              data       : new TextEncoder().encode('foo2'),
              recipient  : alice.did
            });
            const foo2WriteReply = await dwn.processMessage(alice.did, foo2Write.message, { dataStream: foo2Write.dataStream });
            expect(foo2WriteReply.status.code).toBe(202);

            const fooPathRead = await RecordsRead.create({
              filter: {
                module     : moduleDefinition.module,
                modulePath : 'foo',
              },
              dateSort : DateSort.CreatedDescending,
              signer   : Jws.createSigner(alice),
            });
            const fooPathReply = await dwn.processMessage(alice.did, fooPathRead.message);
            expect(fooPathReply.status.code).toBe(200);
            expect(fooPathReply.entry!.recordsWrite!.recordId).toBe(foo2Write.message.recordId);
          });

          it('should return the oldest updated record when `dateSort` is `UpdatedAscending`', async () => {
            const alice = await TestDataGenerator.generateDidKeyPersona();

            const moduleDefinition = { ...nestedModule };
            const modulesConfig = await TestDataGenerator.generateModulesConfigure({
              author: alice,
              moduleDefinition
            });
            const moduleConfigReply = await dwn.processMessage(alice.did, modulesConfig.message);
            expect(moduleConfigReply.status.code).toBe(202);

            const foo1Write = await TestDataGenerator.generateRecordsWrite({
              author     : alice,
              module     : moduleDefinition.module,
              modulePath : 'foo',
              schema     : moduleDefinition.types.foo.schema,
              dataFormat : moduleDefinition.types.foo.dataFormats![0],
              data       : new TextEncoder().encode('foo1'),
              recipient  : alice.did
            });
            const foo1WriteReply = await dwn.processMessage(alice.did, foo1Write.message, { dataStream: foo1Write.dataStream });
            expect(foo1WriteReply.status.code).toBe(202);

            await Time.minimalSleep();

            const foo2Write = await TestDataGenerator.generateRecordsWrite({
              author     : alice,
              module     : moduleDefinition.module,
              modulePath : 'foo',
              schema     : moduleDefinition.types.foo.schema,
              dataFormat : moduleDefinition.types.foo.dataFormats![0],
              data       : new TextEncoder().encode('foo2'),
              recipient  : alice.did
            });
            const foo2WriteReply = await dwn.processMessage(alice.did, foo2Write.message, { dataStream: foo2Write.dataStream });
            expect(foo2WriteReply.status.code).toBe(202);

            const fooPathRead = await RecordsRead.create({
              filter: {
                module     : moduleDefinition.module,
                modulePath : 'foo',
              },
              dateSort : DateSort.UpdatedAscending,
              signer   : Jws.createSigner(alice),
            });
            const fooPathReply = await dwn.processMessage(alice.did, fooPathRead.message);
            expect(fooPathReply.status.code).toBe(200);
            expect(fooPathReply.entry!.recordsWrite!.recordId).toBe(foo1Write.message.recordId);
          });

          it('should return the most recently updated record when `dateSort` is `UpdatedDescending`', async () => {
            const alice = await TestDataGenerator.generateDidKeyPersona();

            const moduleDefinition = { ...nestedModule };
            const modulesConfig = await TestDataGenerator.generateModulesConfigure({
              author: alice,
              moduleDefinition
            });
            const moduleConfigReply = await dwn.processMessage(alice.did, modulesConfig.message);
            expect(moduleConfigReply.status.code).toBe(202);

            const foo1Write = await TestDataGenerator.generateRecordsWrite({
              author     : alice,
              module     : moduleDefinition.module,
              modulePath : 'foo',
              schema     : moduleDefinition.types.foo.schema,
              dataFormat : moduleDefinition.types.foo.dataFormats![0],
              data       : new TextEncoder().encode('foo1'),
              recipient  : alice.did
            });
            const foo1WriteReply = await dwn.processMessage(alice.did, foo1Write.message, { dataStream: foo1Write.dataStream });
            expect(foo1WriteReply.status.code).toBe(202);

            await Time.minimalSleep();

            const foo2Write = await TestDataGenerator.generateRecordsWrite({
              author     : alice,
              module     : moduleDefinition.module,
              modulePath : 'foo',
              schema     : moduleDefinition.types.foo.schema,
              dataFormat : moduleDefinition.types.foo.dataFormats![0],
              data       : new TextEncoder().encode('foo2'),
              recipient  : alice.did
            });
            const foo2WriteReply = await dwn.processMessage(alice.did, foo2Write.message, { dataStream: foo2Write.dataStream });
            expect(foo2WriteReply.status.code).toBe(202);

            const fooPathRead = await RecordsRead.create({
              filter: {
                module     : moduleDefinition.module,
                modulePath : 'foo',
              },
              dateSort : DateSort.UpdatedDescending,
              signer   : Jws.createSigner(alice),
            });
            const fooPathReply = await dwn.processMessage(alice.did, fooPathRead.message);
            expect(fooPathReply.status.code).toBe(200);
            expect(fooPathReply.entry!.recordsWrite!.recordId).toBe(foo2Write.message.recordId);
          });

          it('should return the earliest published record when `dateSort` is `PublishedAscending`', async () => {
            const alice = await TestDataGenerator.generateDidKeyPersona();
            await TestDataGenerator.installDefaultTestModule(dwn, alice);
            const schema = 'aSchema';

            const write1 = await TestDataGenerator.generateRecordsWrite({
              author    : alice,
              schema,
              published : true,
            });
            const write1Reply = await dwn.processMessage(alice.did, write1.message, { dataStream: write1.dataStream });
            expect(write1Reply.status.code).toBe(202);

            await Time.minimalSleep();

            const write2 = await TestDataGenerator.generateRecordsWrite({
              author    : alice,
              schema,
              published : true,
            });
            const write2Reply = await dwn.processMessage(alice.did, write2.message, { dataStream: write2.dataStream });
            expect(write2Reply.status.code).toBe(202);

            const read = await RecordsRead.create({
              filter   : { schema },
              dateSort : DateSort.PublishedAscending,
              signer   : Jws.createSigner(alice),
            });
            const readReply = await dwn.processMessage(alice.did, read.message);
            expect(readReply.status.code).toBe(200);
            expect(readReply.entry!.recordsWrite!.recordId).toBe(write1.message.recordId);
          });

          it('should return the latest published record when `dateSort` is `PublishedDescending`', async () => {
            const alice = await TestDataGenerator.generateDidKeyPersona();
            await TestDataGenerator.installDefaultTestModule(dwn, alice);
            const schema = 'aSchema';

            const write1 = await TestDataGenerator.generateRecordsWrite({
              author    : alice,
              schema,
              published : true,
            });
            const write1Reply = await dwn.processMessage(alice.did, write1.message, { dataStream: write1.dataStream });
            expect(write1Reply.status.code).toBe(202);

            await Time.minimalSleep();

            const write2 = await TestDataGenerator.generateRecordsWrite({
              author    : alice,
              schema,
              published : true,
            });
            const write2Reply = await dwn.processMessage(alice.did, write2.message, { dataStream: write2.dataStream });
            expect(write2Reply.status.code).toBe(202);

            const read = await RecordsRead.create({
              filter   : { schema },
              dateSort : DateSort.PublishedDescending,
              signer   : Jws.createSigner(alice),
            });
            const readReply = await dwn.processMessage(alice.did, read.message);
            expect(readReply.status.code).toBe(200);
            expect(readReply.entry!.recordsWrite!.recordId).toBe(write2.message.recordId);
          });

          describe('broad top-1 visibility', () => {
            it('should skip an unpublished record shadowing a published match for an anonymous read', async () => {
              const alice = await TestDataGenerator.generateDidKeyPersona();
              await TestDataGenerator.installDefaultTestModule(dwn, alice);
              const schema = 'aSchema';

              const publishedWrite = await TestDataGenerator.generateRecordsWrite({ author: alice, schema, published: true });
              const publishedReply = await dwn.processMessage(alice.did, publishedWrite.message, { dataStream: publishedWrite.dataStream });
              expect(publishedReply.status.code).toBe(202);

              await Time.minimalSleep();

              const privateWrite = await TestDataGenerator.generateRecordsWrite({ author: alice, schema, published: false });
              const privateReply = await dwn.processMessage(alice.did, privateWrite.message, { dataStream: privateWrite.dataStream });
              expect(privateReply.status.code).toBe(202);

              const read = await RecordsRead.create({
                filter   : { schema },
                dateSort : DateSort.CreatedDescending,
              });
              const readReply = await dwn.processMessage(alice.did, read.message);
              expect(readReply.status.code).toBe(200);
              expect(readReply.entry!.recordsWrite!.recordId).toBe(publishedWrite.message.recordId);
            });

            it('should skip a full page of hidden records shadowing a published match', async () => {
              const alice = await TestDataGenerator.generateDidKeyPersona();
              await TestDataGenerator.installDefaultTestModule(dwn, alice);
              const schema = 'aSchema';

              const publishedWrite = await TestDataGenerator.generateRecordsWrite({ author: alice, schema, published: true });
              const publishedReply = await dwn.processMessage(alice.did, publishedWrite.message, { dataStream: publishedWrite.dataStream });
              expect(publishedReply.status.code).toBe(202);

              // more hidden records than one candidate page holds, forcing pagination past them
              for (let index = 0; index < 26; index += 1) {
                await Time.minimalSleep();
                const privateWrite = await TestDataGenerator.generateRecordsWrite({ author: alice, schema, published: false });
                const privateReply = await dwn.processMessage(alice.did, privateWrite.message, { dataStream: privateWrite.dataStream });
                expect(privateReply.status.code).toBe(202);
              }

              const read = await RecordsRead.create({
                filter   : { schema },
                dateSort : DateSort.CreatedDescending,
              });
              const readReply = await dwn.processMessage(alice.did, read.message);
              expect(readReply.status.code).toBe(200);
              expect(readReply.entry!.recordsWrite!.recordId).toBe(publishedWrite.message.recordId);
            });

            it('should skip an unauthorized record shadowing a recipient-authorized match', async () => {
              const alice = await TestDataGenerator.generateDidKeyPersona();
              const bob = await TestDataGenerator.generateDidKeyPersona();
              await TestDataGenerator.installDefaultTestModule(dwn, alice);
              const schema = 'aSchema';

              const visibleWrite = await TestDataGenerator.generateRecordsWrite({ author: alice, recipient: bob.did, schema });
              const visibleReply = await dwn.processMessage(alice.did, visibleWrite.message, { dataStream: visibleWrite.dataStream });
              expect(visibleReply.status.code).toBe(202);

              await Time.minimalSleep();

              const hiddenWrite = await TestDataGenerator.generateRecordsWrite({ author: alice, schema });
              const hiddenReply = await dwn.processMessage(alice.did, hiddenWrite.message, { dataStream: hiddenWrite.dataStream });
              expect(hiddenReply.status.code).toBe(202);

              const read = await RecordsRead.create({
                filter   : { schema },
                dateSort : DateSort.CreatedDescending,
                signer   : Jws.createSigner(bob),
              });
              const readReply = await dwn.processMessage(alice.did, read.message);
              expect(readReply.status.code).toBe(200);
              expect(readReply.entry!.recordsWrite!.recordId).toBe(visibleWrite.message.recordId);
            });

            it('should skip a non-occupant record shadowing the occupant under $recordLimit', async () => {
              const alice = await TestDataGenerator.generateDidKeyPersona();
              const module = 'http://example.com/record-limit-read';
              const moduleDefinition: ModuleDefinition = {
                module,
                published : true,
                types     : { post: {} },
                structure : {
                  post: {
                    $recordLimit: { max: 1 },
                  }
                }
              };
              const modulesConfig = await TestDataGenerator.generateModulesConfigure({ author: alice, moduleDefinition });
              const modulesReply = await dwn.processMessage(alice.did, modulesConfig.message);
              expect(modulesReply.status.code).toBe(202);

              const writes = [];
              for (let index = 0; index < 3; index += 1) {
                const write = await TestDataGenerator.generateRecordsWrite({ author: alice, module, modulePath: 'post' });
                const writeReply = await dwn.processMessage(alice.did, write.message, { dataStream: write.dataStream });
                expect(writeReply.status.code).toBe(202);
                writes.push(write);
                await Time.minimalSleep();
              }

              const read = await RecordsRead.create({
                filter   : { module, modulePath: 'post' },
                dateSort : DateSort.CreatedDescending,
                signer   : Jws.createSigner(alice),
              });
              const readReply = await dwn.processMessage(alice.did, read.message);
              expect(readReply.status.code).toBe(200);
              expect(readReply.entry!.recordsWrite!.recordId).toBe(writes[0].message.recordId);
            });

            it('should return the tombstone for an authorized deleted record matching a broad filter', async () => {
              const alice = await TestDataGenerator.generateDidKeyPersona();
              await TestDataGenerator.installDefaultTestModule(dwn, alice);
              const schema = 'aSchema';

              const write = await TestDataGenerator.generateRecordsWrite({ author: alice, schema });
              const writeReply = await dwn.processMessage(alice.did, write.message, { dataStream: write.dataStream });
              expect(writeReply.status.code).toBe(202);

              const recordsDelete = await RecordsDelete.create({ recordId: write.message.recordId, signer: Jws.createSigner(alice) });
              const deleteReply = await dwn.processMessage(alice.did, recordsDelete.message);
              expect(deleteReply.status.code).toBe(202);

              const read = await RecordsRead.create({
                filter : { schema },
                signer : Jws.createSigner(alice),
              });
              const readReply = await dwn.processMessage(alice.did, read.message);
              expect(readReply.status.code).toBe(404);
              expect(readReply.entry?.recordsDelete).toEqual(recordsDelete.message);
              expect(readReply.entry?.initialWrite?.recordId).toBe(write.message.recordId);
            });

            it('should propagate malformed retained state instead of skipping it on a broad read', async () => {
              const alice = await TestDataGenerator.generateDidKeyPersona();
              await TestDataGenerator.installDefaultTestModule(dwn, alice);
              const schema = 'aSchema';

              const visibleWrite = await TestDataGenerator.generateRecordsWrite({ author: alice, schema });
              const visibleReply = await dwn.processMessage(alice.did, visibleWrite.message, { dataStream: visibleWrite.dataStream });
              expect(visibleReply.status.code).toBe(202);

              await Time.minimalSleep();

              const corruptWrite = await TestDataGenerator.generateRecordsWrite({ author: alice, schema });
              const corruptReply = await dwn.processMessage(alice.did, corruptWrite.message, { dataStream: corruptWrite.dataStream });
              expect(corruptReply.status.code).toBe(202);

              const originalParse = RecordsWrite.parse.bind(RecordsWrite);
              sinon.stub(RecordsWrite, 'parse').callsFake(async (message) => {
                if ((message as RecordsWriteMessage).recordId === corruptWrite.message.recordId) {
                  throw new DwnError(DwnErrorCode.RecordsWriteDataCidMismatch, 'retained message is malformed');
                }
                return originalParse(message);
              });

              // the corrupt record ranks first: a skip would return the visible record instead of failing
              const read = await RecordsRead.create({
                filter   : { schema },
                dateSort : DateSort.CreatedDescending,
                signer   : Jws.createSigner(alice),
              });
              await expect(dwn.processMessage(alice.did, read.message)).rejects.toThrow('retained message is malformed');
            });

            it('should propagate operational authorization failures instead of hiding them on a broad read', async () => {
              const alice = await TestDataGenerator.generateDidKeyPersona();
              const bob = await TestDataGenerator.generateDidKeyPersona();
              await TestDataGenerator.installDefaultTestModule(dwn, alice);
              const schema = 'aSchema';

              const write = await TestDataGenerator.generateRecordsWrite({ author: alice, schema });
              const writeReply = await dwn.processMessage(alice.did, write.message, { dataStream: write.dataStream });
              expect(writeReply.status.code).toBe(202);

              sinon.stub(ModuleAuthorization, 'authorizeRead').rejects(new Error('store down'));

              const read = await RecordsRead.create({
                filter : { schema },
                signer : Jws.createSigner(bob),
              });
              await expect(dwn.processMessage(alice.did, read.message)).rejects.toThrow('store down');
            });

            it('should map operational authorization failures to 401 for exact-record reads', async () => {
              const alice = await TestDataGenerator.generateDidKeyPersona();
              const bob = await TestDataGenerator.generateDidKeyPersona();
              await TestDataGenerator.installDefaultTestModule(dwn, alice);
              const schema = 'aSchema';

              const write = await TestDataGenerator.generateRecordsWrite({ author: alice, schema });
              const writeReply = await dwn.processMessage(alice.did, write.message, { dataStream: write.dataStream });
              expect(writeReply.status.code).toBe(202);

              sinon.stub(ModuleAuthorization, 'authorizeRead').rejects(new Error('store down'));

              const read = await RecordsRead.create({
                filter : { recordId: write.message.recordId },
                signer : Jws.createSigner(bob),
              });
              const readReply = await dwn.processMessage(alice.did, read.message);
              expect(readReply.status.code).toBe(401);
            });
          });
        });

        describe('moduleRole based reads', () => {
          it('preserves role authorization when the stored context preference is reordered', async () => {
            const owner = await TestDataGenerator.generateDidKeyPersona();
            const member = await TestDataGenerator.generateDidKeyPersona();
            const definition = {
              module    : 'https://example.com/modules/notebook',
              published : false,
              types     : { notebook: {}, page: {}, editor: {}, viewer: {} },
              structure : {
                notebook: {
                  page: {
                    $actions: [
                      { role: 'notebook/page/editor', can: ['read', 'co-update'] },
                      { role: 'notebook/page/viewer', can: ['read'] },
                    ],
                    editor : { $role: true },
                    viewer : { $role: true },
                  },
                },
              },
            } satisfies ModuleDefinition;
            const configure = await ModulesConfigure.create({ definition, signer: Jws.createSigner(owner) });
            expect((await dwn.processMessage(owner.did, configure.message)).status.code).toBe(202);

            const notebook = await TestDataGenerator.generateRecordsWrite({
              author     : owner,
              module     : definition.module,
              modulePath : 'notebook',
            });
            expect((await dwn.processMessage(owner.did, notebook.message, { dataStream: notebook.dataStream })).status.code).toBe(202);
            const page = await TestDataGenerator.generateRecordsWrite({
              author          : owner,
              parentContextId : notebook.message.contextId,
              module          : definition.module,
              modulePath      : 'notebook/page',
            });
            expect((await dwn.processMessage(owner.did, page.message, { dataStream: page.dataStream })).status.code).toBe(202);
            const viewer = await TestDataGenerator.generateRecordsWrite({
              author          : owner,
              parentContextId : page.message.contextId,
              module          : definition.module,
              modulePath      : 'notebook/page/viewer',
              recipient       : member.did,
            });
            expect((await dwn.processMessage(owner.did, viewer.message, { dataStream: viewer.dataStream })).status.code).toBe(202);

            const assertStoredPreferenceAndAccess = async (expectedRoles: string[]): Promise<void> => {
              const query = await ModulesQuery.create({
                filter : { module: definition.module },
                signer : Jws.createSigner(owner),
              });
              const stored = await dwn.processMessage(owner.did, query.message);
              expect(stored.status.code).toBe(200);
              expect(stored.entries).toHaveLength(1);
              const installed = (stored.entries![0] as ModulesConfigureMessage).descriptor.definition;
              expect(resolveModuleContextRoles(resolveModuleGraph(installed, () => undefined), 'notebook/page')).toEqual(expectedRoles);

              for (const [moduleRole, status] of [['notebook/page/viewer', 200], ['notebook/page/editor', 401]] as const) {
                const read = await RecordsRead.create({
                  filter : { recordId: page.message.recordId },
                  moduleRole,
                  signer : Jws.createSigner(member),
                });
                const reply = await dwn.processMessage(owner.did, read.message);
                expect(reply.status.code).toBe(status);
                if (status === 200) { expect(reply.roleRecordId).toBe(viewer.message.recordId); }
              }
            };

            await assertStoredPreferenceAndAccess(['notebook/page/editor', 'notebook/page/viewer']);
            const reordered = structuredClone(definition);
            reordered.structure.notebook.page.$actions.reverse();
            const update = await ModulesConfigure.create({ definition: reordered, signer: Jws.createSigner(owner) });
            expect((await dwn.processMessage(owner.did, update.message)).status.code).toBe(202);
            await assertStoredPreferenceAndAccess(['notebook/page/viewer', 'notebook/page/editor']);
          });

          it('uses a root-level role to authorize a read', async () => {
            // scenario: Alice writes a chat message writes a chat message. Bob invokes his
            //           friend role in order to read the chat message.

            const alice = await TestDataGenerator.generateDidKeyPersona();
            const bob = await TestDataGenerator.generateDidKeyPersona();

            const moduleDefinition = friendRoleModuleDefinition;

            const modulesConfig = await TestDataGenerator.generateModulesConfigure({
              author: alice,
              moduleDefinition
            });
            const modulesConfigureReply = await dwn.processMessage(alice.did, modulesConfig.message);
            expect(modulesConfigureReply.status.code).toBe(202);

            // Alice writes a 'friend' root-level role record with Bob as recipient
            const friendRoleRecord = await TestDataGenerator.generateRecordsWrite({
              author     : alice,
              recipient  : bob.did,
              module     : moduleDefinition.module,
              modulePath : 'friend',
              data       : new TextEncoder().encode('Bob is my friend'),
            });
            const friendRoleReply = await dwn.processMessage(alice.did, friendRoleRecord.message, { dataStream: friendRoleRecord.dataStream });
            expect(friendRoleReply.status.code).toBe(202);

            // Alice writes a 'chat' record
            const chatRecord = await TestDataGenerator.generateRecordsWrite({
              author     : alice,
              recipient  : alice.did,
              module     : moduleDefinition.module,
              modulePath : 'chat',
              data       : new TextEncoder().encode('Bob can read this cuz he is my friend'),
            });
            const chatReply = await dwn.processMessage(alice.did, chatRecord.message, { dataStream: chatRecord.dataStream });
            expect(chatReply.status.code).toBe(202);

            // Bob reads Alice's chat record
            const readChatRecord = await RecordsRead.create({
              signer : Jws.createSigner(bob),
              filter : {
                recordId: chatRecord.message.recordId,

              },
              moduleRole: 'friend'
            });
            const chatReadReply = await dwn.processMessage(alice.did, readChatRecord.message);
            expect(chatReadReply.status.code).toBe(200);
            expect(chatReadReply.roleRecordId).toBe(friendRoleRecord.message.recordId);
          });

          it('reads a published record without resolving an unheld invoked role', async () => {
            // scenario: Bob reads Alice's published chat record while invoking a 'friend' role he
            //           does not hold. Published data authorizes the read on its own, so the
            //           unusable role invocation neither authorizes nor blocks it.

            const alice = await TestDataGenerator.generateDidKeyPersona();
            const bob = await TestDataGenerator.generateDidKeyPersona();
            const moduleDefinition = friendRoleModuleDefinition;

            const modulesConfig = await TestDataGenerator.generateModulesConfigure({
              author: alice,
              moduleDefinition,
            });
            const modulesConfigureReply = await dwn.processMessage(alice.did, modulesConfig.message);
            expect(modulesConfigureReply.status.code).toBe(202);

            const chatRecord = await TestDataGenerator.generateRecordsWrite({
              author     : alice,
              module     : moduleDefinition.module,
              modulePath : 'chat',
              published  : true,
            });
            const chatReply = await dwn.processMessage(alice.did, chatRecord.message, { dataStream: chatRecord.dataStream });
            expect(chatReply.status.code).toBe(202);

            const readChatRecord = await RecordsRead.create({
              filter     : { recordId: chatRecord.message.recordId },
              moduleRole : 'friend',
              signer     : Jws.createSigner(bob),
            });
            const chatReadReply = await dwn.processMessage(alice.did, readChatRecord.message);
            expect(chatReadReply.status.code).toBe(200);
            // No role resolved, so the reply carries no active role assignment.
            expect(chatReadReply.roleRecordId).toBeUndefined();
          });

          it('reads the tenant\'s own record without resolving an unheld invoked role', async () => {
            // scenario: Alice reads her own chat record while invoking a 'friend' role that names
            //           nobody. Owner authority alone authorizes the read.

            const alice = await TestDataGenerator.generateDidKeyPersona();
            const moduleDefinition = friendRoleModuleDefinition;

            const modulesConfig = await TestDataGenerator.generateModulesConfigure({
              author: alice,
              moduleDefinition,
            });
            const modulesConfigureReply = await dwn.processMessage(alice.did, modulesConfig.message);
            expect(modulesConfigureReply.status.code).toBe(202);

            const chatRecord = await TestDataGenerator.generateRecordsWrite({
              author     : alice,
              module     : moduleDefinition.module,
              modulePath : 'chat',
            });
            const chatReply = await dwn.processMessage(alice.did, chatRecord.message, { dataStream: chatRecord.dataStream });
            expect(chatReply.status.code).toBe(202);

            const readChatRecord = await RecordsRead.create({
              filter     : { recordId: chatRecord.message.recordId },
              moduleRole : 'friend',
              signer     : Jws.createSigner(alice),
            });
            const chatReadReply = await dwn.processMessage(alice.did, readChatRecord.message);
            expect(chatReadReply.status.code).toBe(200);
            expect(chatReadReply.roleRecordId).toBeUndefined();
          });

          it('still resolves the invoked role for a replication-support read of a published record', async () => {
            // scenario: Bob invokes his 'friend' role on a replication-support read of a published
            //           record. The published short-circuit must not answer it, because the
            //           response closure is scoped to the invoked role.

            const alice = await TestDataGenerator.generateDidKeyPersona();
            const bob = await TestDataGenerator.generateDidKeyPersona();
            const moduleDefinition = friendRoleModuleDefinition;

            const modulesConfig = await TestDataGenerator.generateModulesConfigure({
              author: alice,
              moduleDefinition,
            });
            const modulesConfigureReply = await dwn.processMessage(alice.did, modulesConfig.message);
            expect(modulesConfigureReply.status.code).toBe(202);

            const friendRoleRecord = await TestDataGenerator.generateRecordsWrite({
              author     : alice,
              recipient  : bob.did,
              module     : moduleDefinition.module,
              modulePath : 'friend',
              data       : new TextEncoder().encode('Bob is my friend'),
            });
            const friendRoleReply = await dwn.processMessage(
              alice.did, friendRoleRecord.message, { dataStream: friendRoleRecord.dataStream },
            );
            expect(friendRoleReply.status.code).toBe(202);

            const chatRecord = await TestDataGenerator.generateRecordsWrite({
              author     : alice,
              module     : moduleDefinition.module,
              modulePath : 'chat',
              published  : true,
            });
            const chatReply = await dwn.processMessage(alice.did, chatRecord.message, { dataStream: chatRecord.dataStream });
            expect(chatReply.status.code).toBe(202);

            const supportRead = await RecordsRead.create({
              filter                    : { recordId: chatRecord.message.recordId },
              includeReplicationSupport : true,
              moduleRole                : 'friend',
              signer                    : Jws.createSigner(bob),
            });
            const supportReply = await dwn.processMessage(alice.did, supportRead.message);
            // A root-level role has no context, so this closure is still unsupported — but the
            // rejection proves the role resolved rather than the published short-circuit answering.
            expect(supportReply.status.code).toBe(400);
            expect(supportReply.status.detail).toContain(DwnErrorCode.RecordsReadReplicationSupportUnsupported);
          });

          it('rejects root-level role authorized reads if the moduleRole is not a valid module path to an active role record', async () => {
            // scenario: Alice writes a chat message writes a chat message. Bob tries to invoke the 'chat' role,
            //           but 'chat' is not a role.

            const alice = await TestDataGenerator.generateDidKeyPersona();
            const bob = await TestDataGenerator.generateDidKeyPersona();

            const moduleDefinition = friendRoleModuleDefinition;

            const modulesConfig = await TestDataGenerator.generateModulesConfigure({
              author: alice,
              moduleDefinition
            });
            const modulesConfigureReply = await dwn.processMessage(alice.did, modulesConfig.message);
            expect(modulesConfigureReply.status.code).toBe(202);

            // Alice writes a 'chat' record
            const chatRecord = await TestDataGenerator.generateRecordsWrite({
              author     : alice,
              recipient  : alice.did,
              module     : moduleDefinition.module,
              modulePath : 'chat',
              data       : new TextEncoder().encode('Blah blah blah'),
            });
            const chatReply = await dwn.processMessage(alice.did, chatRecord.message, { dataStream: chatRecord.dataStream });
            expect(chatReply.status.code).toBe(202);

            // Bob tries to invoke a 'chat' role but 'chat' is not a role
            const readChatRecord = await RecordsRead.create({
              signer : Jws.createSigner(bob),
              filter : {
                recordId: chatRecord.message.recordId,
              },
              moduleRole: 'chat'
            });
            const chatReadReply = await dwn.processMessage(alice.did, readChatRecord.message);
            expect(chatReadReply.status.code).toBe(401);
            expect(chatReadReply.status.detail).toContain(DwnErrorCode.ModuleAuthorizationNotARole);
          });

          it('rejects root-level role authorized reads if there is no active role for the recipient', async () => {
            // scenario: Alice writes a chat message writes a chat message. Bob tries to invoke a role,
            //           but he has not been given one.

            const alice = await TestDataGenerator.generateDidKeyPersona();
            const bob = await TestDataGenerator.generateDidKeyPersona();

            const moduleDefinition = friendRoleModuleDefinition;

            const modulesConfig = await TestDataGenerator.generateModulesConfigure({
              author: alice,
              moduleDefinition
            });
            const modulesConfigureReply = await dwn.processMessage(alice.did, modulesConfig.message);
            expect(modulesConfigureReply.status.code).toBe(202);

            // Alice writes a 'chat' record
            const chatRecord = await TestDataGenerator.generateRecordsWrite({
              author     : alice,
              recipient  : alice.did,
              module     : moduleDefinition.module,
              modulePath : 'chat',
              data       : new TextEncoder().encode('Blah blah blah'),
            });
            const chatReply = await dwn.processMessage(alice.did, chatRecord.message, { dataStream: chatRecord.dataStream });
            expect(chatReply.status.code).toBe(202);

            // Bob tries to invoke a 'friend' role but he is not a 'friend'
            const readChatRecord = await RecordsRead.create({
              signer : Jws.createSigner(bob),
              filter : {
                recordId: chatRecord.message.recordId,
              },
              moduleRole: 'friend',
            });
            const chatReadReply = await dwn.processMessage(alice.did, readChatRecord.message);
            expect(chatReadReply.status.code).toBe(401);
            expect(chatReadReply.status.detail).toContain(DwnErrorCode.ModuleAuthorizationMatchingRoleRecordNotFound);
          });

          it('can authorize a read using a context role', async () => {
            // scenario: Alice creates a thread and adds Bob to the 'thread/participant' role. Alice writes a chat message.
            //           Bob invokes the record to read in the chat message.

            const alice = await TestDataGenerator.generateDidKeyPersona();
            const bob = await TestDataGenerator.generateDidKeyPersona();

            const moduleDefinition = threadRoleModuleDefinition;

            const modulesConfig = await TestDataGenerator.generateModulesConfigure({
              author: alice,
              moduleDefinition
            });
            const modulesConfigureReply = await dwn.processMessage(alice.did, modulesConfig.message);
            expect(modulesConfigureReply.status.code).toBe(202);

            // Alice creates a thread
            const threadRecord = await TestDataGenerator.generateRecordsWrite({
              author     : alice,
              module     : moduleDefinition.module,
              modulePath : 'thread'
            });
            const threadRecordReply = await dwn.processMessage(alice.did, threadRecord.message, { dataStream: threadRecord.dataStream });
            expect(threadRecordReply.status.code).toBe(202);

            // Alice adds Bob as a 'thread/participant' in that thread
            const participantRecord = await TestDataGenerator.generateRecordsWrite({
              author          : alice,
              recipient       : bob.did,
              module          : moduleDefinition.module,
              modulePath      : 'thread/participant',
              parentContextId : threadRecord.message.contextId,
            });
            const participantRecordReply =
              await dwn.processMessage(alice.did, participantRecord.message, { dataStream: participantRecord.dataStream });
            expect(participantRecordReply.status.code).toBe(202);

            // Alice writes a chat message in the thread
            const chatRecord = await TestDataGenerator.generateRecordsWrite({
              author          : alice,
              module          : moduleDefinition.module,
              modulePath      : 'thread/chat',
              parentContextId : threadRecord.message.contextId,
            });
            const chatRecordReply = await dwn.processMessage(alice.did, chatRecord.message, { dataStream: chatRecord.dataStream });
            expect(chatRecordReply.status.code).toBe(202);

            // Bob is able to read his own 'participant' role
            // He doesn't need to invoke the role because recipients of a record are always authorized to read it
            const participantRead = await RecordsRead.create({
              signer : Jws.createSigner(bob),
              filter : {
                modulePath : 'thread/participant',
                recipient  : bob.did,
                contextId  : threadRecord.message.contextId
              },
            });
            const participantReadReply = await dwn.processMessage(alice.did, participantRead.message);
            expect(participantReadReply.status.code).toBe(200);

            // Bob is able to read the thread root record
            const threadRead = await RecordsRead.create({
              signer : Jws.createSigner(bob),
              filter : {
                recordId: participantReadReply.entry!.recordsWrite!.descriptor.parentId,
              },
              moduleRole: 'thread/participant'
            });
            const threadReadReply = await dwn.processMessage(alice.did, threadRead.message);
            expect(threadReadReply.status.code).toBe(200);

            // Bob invokes his 'participant' role to read the chat message
            const chatRead = await RecordsRead.create({
              signer : Jws.createSigner(bob),
              filter : {
                recordId: chatRecord.message.recordId,
              },
              moduleRole: 'thread/participant'
            });
            const chatReadReply = await dwn.processMessage(alice.did, chatRead.message);
            expect(chatReadReply.status.code).toBe(200);

            const chatDelete = await RecordsDelete.create({
              recordId : chatRecord.message.recordId,
              signer   : Jws.createSigner(alice),
            });
            expect((await dwn.processMessage(alice.did, chatDelete.message)).status.code).toBe(202);

            const deletedChatRead = await RecordsRead.create({
              filter     : { recordId: chatRecord.message.recordId },
              moduleRole : 'thread/participant',
              signer     : Jws.createSigner(bob),
            });
            const deletedChatReply = await dwn.processMessage(alice.did, deletedChatRead.message);
            expect(deletedChatReply.status.code).toBe(404);
            expect(deletedChatReply.entry?.recordsDelete).toEqual(chatDelete.message);
            expect(deletedChatReply.roleRecordId).toBe(participantRecord.message.recordId);
          });

          it('should not allow context role to be invoked against a wrong context', async () => {
            // scenario: Alice creates a thread and adds Bob as a participant. Alice creates another thread. Bob tries and fails to invoke his
            //           context role to write a chat in the second thread

            const alice = await TestDataGenerator.generateDidKeyPersona();
            const bob = await TestDataGenerator.generateDidKeyPersona();

            const moduleDefinition = threadRoleModuleDefinition;

            const modulesConfig = await TestDataGenerator.generateModulesConfigure({
              author: alice,
              moduleDefinition
            });
            const modulesConfigureReply = await dwn.processMessage(alice.did, modulesConfig.message);
            expect(modulesConfigureReply.status.code).toBe(202);

            // Alice creates a thread
            const threadRecord1 = await TestDataGenerator.generateRecordsWrite({
              author     : alice,
              recipient  : bob.did,
              module     : moduleDefinition.module,
              modulePath : 'thread'
            });
            const threadRecordReply1 = await dwn.processMessage(alice.did, threadRecord1.message, { dataStream: threadRecord1.dataStream });
            expect(threadRecordReply1.status.code).toBe(202);

            // Alice adds Bob as a 'thread/participant' in that thread
            const participantRecord = await TestDataGenerator.generateRecordsWrite({
              author          : alice,
              recipient       : bob.did,
              module          : moduleDefinition.module,
              modulePath      : 'thread/participant',
              parentContextId : threadRecord1.message.contextId,
            });
            const participantRecordReply =
              await dwn.processMessage(alice.did, participantRecord.message, { dataStream: participantRecord.dataStream });
            expect(participantRecordReply.status.code).toBe(202);

            // Alice creates a second thread
            const threadRecord2 = await TestDataGenerator.generateRecordsWrite({
              author     : alice,
              recipient  : bob.did,
              module     : moduleDefinition.module,
              modulePath : 'thread'
            });
            const threadRecordReply2 = await dwn.processMessage(alice.did, threadRecord2.message, { dataStream: threadRecord2.dataStream });
            expect(threadRecordReply2.status.code).toBe(202);

            // Alice writes a chat message in the thread
            const chatRecord = await TestDataGenerator.generateRecordsWrite({
              author          : alice,
              module          : moduleDefinition.module,
              modulePath      : 'thread/chat',
              parentContextId : threadRecord2.message.contextId,
            });
            const chatRecordReply = await dwn.processMessage(alice.did, chatRecord.message, { dataStream: chatRecord.dataStream });
            expect(chatRecordReply.status.code).toBe(202);

            // Bob invokes his 'participant' role to read the chat message
            const chatRead = await RecordsRead.create({
              signer : Jws.createSigner(bob),
              filter : {
                recordId: chatRecord.message.recordId,
              },
              moduleRole: 'thread/participant'
            });
            const chatReadReply = await dwn.processMessage(alice.did, chatRead.message);
            expect(chatReadReply.status.code).toBe(401);
            expect(chatReadReply.status.detail).toContain(DwnErrorCode.ModuleAuthorizationMatchingRoleRecordNotFound);
          });
        });
      });

      describe('grant based reads', () => {
        it('rejects with 401 an external party attempts to RecordReads if grant has different DWN method scope', async () => {
          // scenario: Alice grants Bob access to RecordsWrite, then Bob tries to invoke the grant with RecordsRead

          const alice = await TestDataGenerator.generateDidKeyPersona();
          const bob = await TestDataGenerator.generateDidKeyPersona();
          await TestDataGenerator.installDefaultTestModule(dwn, alice);

          // Alice writes a record which Bob will later try to read
          const { recordsWrite, dataStream } = await TestDataGenerator.generateRecordsWrite({
            author: alice,
          });
          const recordsWriteReply = await dwn.processMessage(alice.did, recordsWrite.message, { dataStream });
          expect(recordsWriteReply.status.code).toBe(202);

          // Alice gives Bob a permission grant with scope RecordsRead
          const permissionGrant = await PermissionsModule.createGrant({
            signer      : Jws.createSigner(alice),
            grantedTo   : bob.did,
            dateExpires : Time.createOffsetTimestamp({ seconds: 60 * 60 * 24 }), // 24 hours
            scope       : {
              interface : DwnInterfaceName.Records,
              method    : DwnMethodName.Write,
              module    : 'http://example.com/module/test',
            }
          });
          const grantDataStream = DataStream.fromBytes(permissionGrant.permissionGrantBytes);
          const permissionGrantWriteReply = await dwn.processMessage(
            alice.did,
            permissionGrant.recordsWrite.message,
            { dataStream: grantDataStream }
          );
          expect(permissionGrantWriteReply.status.code).toBe(202);

          // Bob tries to RecordsRead
          const recordsRead = await RecordsRead.create({
            filter: {
              recordId: recordsWrite.message.recordId,
            },
            signer            : Jws.createSigner(bob),
            permissionGrantId : permissionGrant.recordsWrite.message.recordId,
          });
          const recordsReadReply = await dwn.processMessage(alice.did, recordsRead.message);
          expect(recordsReadReply.status.code).toBe(401);
          expect(recordsReadReply.status.detail).toContain(DwnErrorCode.GrantAuthorizationMethodMismatch);
        });

        describe('module records', () => {
          it('allows reads of module records with unrestricted grant scopes', async () => {
            // scenario: Alice writes a module record. Alice gives Bob a grant to read all records in her DWN
            //           Bob invokes that grant to read the module record.

            const alice = await TestDataGenerator.generateDidKeyPersona();
            const bob = await TestDataGenerator.generateDidKeyPersona();

            const moduleDefinition = minimalModuleDefinition;

            // Alice installs the module
            const modulesConfig = await TestDataGenerator.generateModulesConfigure({
              author: alice,
              moduleDefinition
            });
            const modulesConfigureReply = await dwn.processMessage(alice.did, modulesConfig.message);
            expect(modulesConfigureReply.status.code).toBe(202);

            // Alice writes a record which Bob will later try to read
            const { recordsWrite, dataStream, dataBytes } = await TestDataGenerator.generateRecordsWrite({
              author     : alice,
              module     : moduleDefinition.module,
              modulePath : 'foo',
            });
            const recordsWriteReply = await dwn.processMessage(alice.did, recordsWrite.message, { dataStream });
            expect(recordsWriteReply.status.code).toBe(202);

            // Alice gives Bob a permission grant with scope RecordsRead
            const permissionGrant = await PermissionsModule.createGrant({
              signer      : Jws.createSigner(alice),
              grantedTo   : bob.did,
              dateExpires : Time.createOffsetTimestamp({ seconds: 60 * 60 * 24 }), // 24 hours
              scope       : {
                interface : DwnInterfaceName.Records,
                method    : DwnMethodName.Read,
                module    : moduleDefinition.module,
              }
            });
            const grantDataStream = DataStream.fromBytes(permissionGrant.permissionGrantBytes);
            const permissionGrantWriteReply = await dwn.processMessage(
              alice.did,
              permissionGrant.recordsWrite.message,
              { dataStream: grantDataStream }
            );
            expect(permissionGrantWriteReply.status.code).toBe(202);

            // Bob is unable to read the record without using the permission grant
            const recordsReadWithoutGrant = await RecordsRead.create({
              filter: {

                recordId: recordsWrite.message.recordId,
              },
              signer: Jws.createSigner(bob),
            });
            const recordsReadWithoutGrantReply = await dwn.processMessage(alice.did, recordsReadWithoutGrant.message);
            expect(recordsReadWithoutGrantReply.status.code).toBe(401);
            expect(recordsReadWithoutGrantReply.status.detail).toContain(DwnErrorCode.ModuleAuthorizationActionRulesNotFound);

            // Bob is able to read the record when he uses the permission grant
            const recordsReadWithGrant = await RecordsRead.create({
              filter: {
                recordId: recordsWrite.message.recordId,
              },
              signer            : Jws.createSigner(bob),
              permissionGrantId : permissionGrant.recordsWrite.message.recordId,
            });
            const recordsReadWithGrantReply = await dwn.processMessage(alice.did, recordsReadWithGrant.message);
            expect(recordsReadWithGrantReply.status.code).toBe(200);
            expect(recordsReadWithGrantReply.entry!.recordsWrite!.recordId).toBe(recordsWrite.message.recordId);
            const dataFetched = await DataStream.toBytes(recordsReadWithGrantReply.entry!.data!);
            expect(ArrayUtility.byteArraysEqual(dataFetched, dataBytes!)).toBe(true);
          });

          it('allows reads of module records with matching module grant scopes', async () => {
            // scenario: Alice writes a module record. Alice gives Bob a grant to read all records in the module
            //           Bob invokes that grant to read the module record.

            const alice = await TestDataGenerator.generateDidKeyPersona();
            const bob = await TestDataGenerator.generateDidKeyPersona();

            const moduleDefinition = minimalModuleDefinition;

            // Alice installs the module
            const modulesConfig = await TestDataGenerator.generateModulesConfigure({
              author: alice,
              moduleDefinition
            });
            const modulesConfigureReply = await dwn.processMessage(alice.did, modulesConfig.message);
            expect(modulesConfigureReply.status.code).toBe(202);

            // Alice writes a record which Bob will later try to read
            const { recordsWrite, dataStream, dataBytes } = await TestDataGenerator.generateRecordsWrite({
              author     : alice,
              module     : moduleDefinition.module,
              modulePath : 'foo',
            });
            const recordsWriteReply = await dwn.processMessage(alice.did, recordsWrite.message, { dataStream });
            expect(recordsWriteReply.status.code).toBe(202);

            // Alice gives Bob a permission grant with scope RecordsRead
            const permissionGrant = await PermissionsModule.createGrant({
              signer      : Jws.createSigner(alice),
              grantedTo   : bob.did,
              dateExpires : Time.createOffsetTimestamp({ seconds: 60 * 60 * 24 }), // 24 hours
              scope       : {
                interface : DwnInterfaceName.Records,
                method    : DwnMethodName.Read,
                module    : moduleDefinition.module,
              }
            });
            const grantDataStream = DataStream.fromBytes(permissionGrant.permissionGrantBytes);
            const permissionGrantWriteReply = await dwn.processMessage(
              alice.did,
              permissionGrant.recordsWrite.message,
              { dataStream: grantDataStream }
            );
            expect(permissionGrantWriteReply.status.code).toBe(202);

            // Bob is unable to read the record without using the permission grant
            const recordsReadWithoutGrant = await RecordsRead.create({
              filter: {
                recordId: recordsWrite.message.recordId,
              },
              signer: Jws.createSigner(bob),
            });
            const recordsReadWithoutGrantReply = await dwn.processMessage(alice.did, recordsReadWithoutGrant.message);
            expect(recordsReadWithoutGrantReply.status.code).toBe(401);
            expect(recordsReadWithoutGrantReply.status.detail).toContain(DwnErrorCode.ModuleAuthorizationActionRulesNotFound);

            // Bob is able to read the record when he uses the permission grant
            const recordsReadWithGrant = await RecordsRead.create({
              filter: {
                recordId: recordsWrite.message.recordId,
              },
              signer            : Jws.createSigner(bob),
              permissionGrantId : permissionGrant.recordsWrite.message.recordId,
            });
            const recordsReadWithGrantReply = await dwn.processMessage(alice.did, recordsReadWithGrant.message);
            expect(recordsReadWithGrantReply.status.code).toBe(200);
            expect(recordsReadWithGrantReply.entry!.recordsWrite!.recordId).toBe(recordsWrite.message.recordId);
            const dataFetched = await DataStream.toBytes(recordsReadWithGrantReply.entry!.data!);
            expect(ArrayUtility.byteArraysEqual(dataFetched, dataBytes!)).toBe(true);
          });

          it('rejects reads of module records with mismatching module grant scopes', async () => {
            // scenario: Alice writes a module record. Alice gives Bob a grant to read a different module
            //           Bob invokes that grant to read the module record, but fails.

            const alice = await TestDataGenerator.generateDidKeyPersona();
            const bob = await TestDataGenerator.generateDidKeyPersona();

            const moduleDefinition = minimalModuleDefinition;

            // Alice installs the module
            const modulesConfig = await TestDataGenerator.generateModulesConfigure({
              author: alice,
              moduleDefinition
            });
            const modulesConfigureReply = await dwn.processMessage(alice.did, modulesConfig.message);
            expect(modulesConfigureReply.status.code).toBe(202);

            // Alice writes a record which Bob will later try to read
            const { recordsWrite, dataStream } = await TestDataGenerator.generateRecordsWrite({
              author     : alice,
              module     : moduleDefinition.module,
              modulePath : 'foo',
            });
            const recordsWriteReply = await dwn.processMessage(alice.did, recordsWrite.message, { dataStream });
            expect(recordsWriteReply.status.code).toBe(202);

            // Alice gives Bob a permission grant with scope RecordsRead
            const permissionGrant = await PermissionsModule.createGrant({
              signer      : Jws.createSigner(alice),
              grantedTo   : bob.did,
              dateExpires : Time.createOffsetTimestamp({ seconds: 60 * 60 * 24 }), // 24 hours
              scope       : {
                interface : DwnInterfaceName.Records,
                method    : DwnMethodName.Read,
                module    : 'a-different-module'
              }
            });
            const grantDataStream = DataStream.fromBytes(permissionGrant.permissionGrantBytes);
            const permissionGrantWriteReply = await dwn.processMessage(
              alice.did,
              permissionGrant.recordsWrite.message,
              { dataStream: grantDataStream }
            );
            expect(permissionGrantWriteReply.status.code).toBe(202);

            // Bob is unable to read the record using the mismatched permission grant
            const recordsReadWithoutGrant = await RecordsRead.create({
              filter: {
                recordId: recordsWrite.message.recordId,
              },
              signer            : Jws.createSigner(bob),
              permissionGrantId : permissionGrant.recordsWrite.message.recordId,
            });
            const recordsReadWithoutGrantReply = await dwn.processMessage(alice.did, recordsReadWithoutGrant.message);
            expect(recordsReadWithoutGrantReply.status.code).toBe(401);
            expect(recordsReadWithoutGrantReply.status.detail).toContain(DwnErrorCode.RecordsGrantAuthorizationScopeModuleMismatch);
          });

          it('allows reads of records in the contextId specified in the grant', async () => {
            // scenario: Alice grants Bob access to RecordsRead records with a specific contextId.
            //           Bob uses it to read a record in that context.
            const alice = await TestDataGenerator.generateDidKeyPersona();
            const bob = await TestDataGenerator.generateDidKeyPersona();

            const moduleDefinition = minimalModuleDefinition;

            // Alice installs the module
            const modulesConfig = await TestDataGenerator.generateModulesConfigure({
              author: alice,
              moduleDefinition
            });
            const modulesConfigureReply = await dwn.processMessage(alice.did, modulesConfig.message);
            expect(modulesConfigureReply.status.code).toBe(202);

            // Alice writes a record which Bob will later try to read
            const { recordsWrite, dataStream } = await TestDataGenerator.generateRecordsWrite({
              author     : alice,
              module     : moduleDefinition.module,
              modulePath : 'foo',
            });
            const recordsWriteReply = await dwn.processMessage(alice.did, recordsWrite.message, { dataStream });
            expect(recordsWriteReply.status.code).toBe(202);

            // Alice gives Bob a permission grant with scope RecordsRead
            const permissionGrant = await PermissionsModule.createGrant({
              signer      : Jws.createSigner(alice),
              grantedTo   : bob.did,
              dateExpires : Time.createOffsetTimestamp({ seconds: 60 * 60 * 24 }), // 24 hours
              scope       : {
                interface : DwnInterfaceName.Records,
                method    : DwnMethodName.Read,
                module    : moduleDefinition.module,
                contextId : recordsWrite.message.contextId,
              }
            });
            const grantDataStream = DataStream.fromBytes(permissionGrant.permissionGrantBytes);
            const permissionGrantWriteReply = await dwn.processMessage(
              alice.did,
              permissionGrant.recordsWrite.message,
              { dataStream: grantDataStream }
            );
            expect(permissionGrantWriteReply.status.code).toBe(202);

            // Bob is unable to read the record using the mismatched permission grant
            const recordsReadWithoutGrant = await RecordsRead.create({
              filter: {
                recordId: recordsWrite.message.recordId,
              },
              signer            : Jws.createSigner(bob),
              permissionGrantId : permissionGrant.recordsWrite.message.recordId,
            });
            const recordsReadWithoutGrantReply = await dwn.processMessage(alice.did, recordsReadWithoutGrant.message);
            expect(recordsReadWithoutGrantReply.status.code).toBe(200);
          });

          it('rejects reads of records in a different contextId than is specified in the grant', async () => {
            // scenario: Alice grants Bob access to RecordsRead records with a specific contextId.
            //           Bob tries and fails to invoke the grant in order to read a record outside of the context.
            const alice = await TestDataGenerator.generateDidKeyPersona();
            const bob = await TestDataGenerator.generateDidKeyPersona();

            const moduleDefinition = minimalModuleDefinition;

            // Alice installs the module
            const modulesConfig = await TestDataGenerator.generateModulesConfigure({
              author: alice,
              moduleDefinition
            });
            const modulesConfigureReply = await dwn.processMessage(alice.did, modulesConfig.message);
            expect(modulesConfigureReply.status.code).toBe(202);

            // Alice writes a record which Bob will later try to read
            const { recordsWrite, dataStream } = await TestDataGenerator.generateRecordsWrite({
              author     : alice,
              module     : moduleDefinition.module,
              modulePath : 'foo',
            });
            const recordsWriteReply = await dwn.processMessage(alice.did, recordsWrite.message, { dataStream });
            expect(recordsWriteReply.status.code).toBe(202);

            // Alice gives Bob a permission grant with scope RecordsRead
            const permissionGrant = await PermissionsModule.createGrant({
              signer      : Jws.createSigner(alice),
              grantedTo   : bob.did,
              dateExpires : Time.createOffsetTimestamp({ seconds: 60 * 60 * 24 }), // 24 hours
              scope       : {
                interface : DwnInterfaceName.Records,
                method    : DwnMethodName.Read,
                module    : moduleDefinition.module,
                contextId : await TestDataGenerator.randomCborSha256Cid(), // different contextId than what Bob will try to read
              }
            });
            const grantDataStream = DataStream.fromBytes(permissionGrant.permissionGrantBytes);
            const permissionGrantWriteReply = await dwn.processMessage(
              alice.did,
              permissionGrant.recordsWrite.message,
              { dataStream: grantDataStream }
            );
            expect(permissionGrantWriteReply.status.code).toBe(202);

            // Bob is unable to read the record using the mismatched permission grant
            const recordsReadWithoutGrant = await RecordsRead.create({
              filter: {
                recordId: recordsWrite.message.recordId,
              },
              signer            : Jws.createSigner(bob),
              permissionGrantId : permissionGrant.recordsWrite.message.recordId,
            });
            const recordsReadWithoutGrantReply = await dwn.processMessage(alice.did, recordsReadWithoutGrant.message);
            expect(recordsReadWithoutGrantReply.status.code).toBe(401);
            expect(recordsReadWithoutGrantReply.status.detail).toContain(DwnErrorCode.RecordsGrantAuthorizationScopeContextIdMismatch);
          });

          it('allows reads of records in the modulePath specified in the grant', async () => {
            // scenario: Alice grants Bob access to RecordsRead records with a specific modulePath.
            //           Bob uses it to read a record in that modulePath.
            const alice = await TestDataGenerator.generateDidKeyPersona();
            const bob = await TestDataGenerator.generateDidKeyPersona();

            const moduleDefinition = minimalModuleDefinition;

            // Alice installs the module
            const modulesConfig = await TestDataGenerator.generateModulesConfigure({
              author: alice,
              moduleDefinition
            });
            const modulesConfigureReply = await dwn.processMessage(alice.did, modulesConfig.message);
            expect(modulesConfigureReply.status.code).toBe(202);

            // Alice writes a record which Bob will later try to read
            const { recordsWrite, dataStream } = await TestDataGenerator.generateRecordsWrite({
              author     : alice,
              module     : moduleDefinition.module,
              modulePath : 'foo',
            });
            const recordsWriteReply = await dwn.processMessage(alice.did, recordsWrite.message, { dataStream });
            expect(recordsWriteReply.status.code).toBe(202);

            // Alice gives Bob a permission grant with scope RecordsRead
            const permissionGrant = await PermissionsModule.createGrant({
              signer      : Jws.createSigner(alice),
              grantedTo   : bob.did,
              dateExpires : Time.createOffsetTimestamp({ seconds: 60 * 60 * 24 }), // 24 hours
              scope       : {
                interface  : DwnInterfaceName.Records,
                method     : DwnMethodName.Read,
                module     : moduleDefinition.module,
                modulePath : recordsWrite.message.descriptor.modulePath,
              }
            });
            const grantDataStream = DataStream.fromBytes(permissionGrant.permissionGrantBytes);
            const permissionGrantWriteReply = await dwn.processMessage(
              alice.did,
              permissionGrant.recordsWrite.message,
              { dataStream: grantDataStream }
            );
            expect(permissionGrantWriteReply.status.code).toBe(202);

            // Bob is unable to read the record using the mismatched permission grant
            const recordsReadWithoutGrant = await RecordsRead.create({
              filter: {
                recordId: recordsWrite.message.recordId,
              },
              signer            : Jws.createSigner(bob),
              permissionGrantId : permissionGrant.recordsWrite.message.recordId,
            });
            const recordsReadWithoutGrantReply = await dwn.processMessage(alice.did, recordsReadWithoutGrant.message);
            expect(recordsReadWithoutGrantReply.status.code).toBe(200);
          });

          it('rejects reads of records in a different modulePath than is specified in the grant', async () => {
            // scenario: Alice grants Bob access to RecordsRead records with a specific modulePath.
            //           Bob tries and fails to invoke the grant in order to read a record outside of the modulePath.
            const alice = await TestDataGenerator.generateDidKeyPersona();
            const bob = await TestDataGenerator.generateDidKeyPersona();

            const moduleDefinition = minimalModuleDefinition;

            // Alice installs the module
            const modulesConfig = await TestDataGenerator.generateModulesConfigure({
              author: alice,
              moduleDefinition
            });
            const modulesConfigureReply = await dwn.processMessage(alice.did, modulesConfig.message);
            expect(modulesConfigureReply.status.code).toBe(202);

            // Alice writes a record which Bob will later try to read
            const { recordsWrite, dataStream } = await TestDataGenerator.generateRecordsWrite({
              author     : alice,
              module     : moduleDefinition.module,
              modulePath : 'foo',
            });
            const recordsWriteReply = await dwn.processMessage(alice.did, recordsWrite.message, { dataStream });
            expect(recordsWriteReply.status.code).toBe(202);

            // Alice gives Bob a permission grant with scope RecordsRead
            const permissionGrant = await PermissionsModule.createGrant({
              signer      : Jws.createSigner(alice),
              grantedTo   : bob.did,
              dateExpires : Time.createOffsetTimestamp({ seconds: 60 * 60 * 24 }), // 24 hours
              scope       : {
                interface  : DwnInterfaceName.Records,
                method     : DwnMethodName.Read,
                module     : moduleDefinition.module,
                modulePath : 'different-module-path', // different module path than what Bob will try to read
              }
            });
            const grantDataStream = DataStream.fromBytes(permissionGrant.permissionGrantBytes);
            const permissionGrantWriteReply = await dwn.processMessage(
              alice.did,
              permissionGrant.recordsWrite.message,
              { dataStream: grantDataStream }
            );
            expect(permissionGrantWriteReply.status.code).toBe(202);

            // Bob is unable to read the record using the mismatched permission grant
            const recordsReadWithoutGrant = await RecordsRead.create({
              filter: {
                recordId: recordsWrite.message.recordId,
              },
              signer            : Jws.createSigner(bob),
              permissionGrantId : permissionGrant.recordsWrite.message.recordId,
            });
            const recordsReadWithoutGrantReply = await dwn.processMessage(alice.did, recordsReadWithoutGrant.message);
            expect(recordsReadWithoutGrantReply.status.code).toBe(401);
            expect(recordsReadWithoutGrantReply.status.detail).toContain(DwnErrorCode.RecordsGrantAuthorizationScopeModulePathMismatch);
          });
        });
      });

      it('should return 404 RecordRead if data does not exist', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();

        const recordsRead = await RecordsRead.create({
          filter: {
            recordId: `non-existent-record-id`,
          },
          signer: Jws.createSigner(alice)
        });

        const readReply = await dwn.processMessage(alice.did, recordsRead.message);
        expect(readReply.status.code).toBe(404);
      });

      it('should return 404 RecordRead if data has been deleted', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        await TestDataGenerator.installDefaultTestModule(dwn, alice);

        // insert public data
        const { message, dataStream } = await TestDataGenerator.generateRecordsWrite({ author: alice, published: true });
        const writeReply = await dwn.processMessage(alice.did, message, { dataStream });
        expect(writeReply.status.code).toBe(202);

        // ensure data is inserted
        const queryData = await TestDataGenerator.generateRecordsQuery({
          author : alice,
          filter : { recordId: message.recordId }
        });

        const reply = await dwn.processMessage(alice.did, queryData.message);
        expect(reply.status.code).toBe(200);
        expect(reply.entries).toHaveLength(1);

        // RecordsDelete
        const recordsDelete = await RecordsDelete.create({
          recordId : message.recordId,
          signer   : Jws.createSigner(alice)
        });

        const deleteReply = await dwn.processMessage(alice.did, recordsDelete.message);
        expect(deleteReply.status.code).toBe(202);

        // RecordsRead
        const recordsRead = await RecordsRead.create({
          filter: {
            recordId: message.recordId,
          },
          signer: Jws.createSigner(alice)
        });

        const readReply = await dwn.processMessage(alice.did, recordsRead.message);
        expect(readReply.status.code).toBe(404);
      });

      it('should return 410 with recordsWrite when data store cannot locate the data for large records', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        await TestDataGenerator.installDefaultTestModule(dwn, alice);

        sinon.stub(dataStore, 'get').resolves(undefined);

        // insert data larger than the allowed amount in encodedData
        const { message, dataStream } = await TestDataGenerator.generateRecordsWrite({
          author : alice,
          data   : TestDataGenerator.randomBytes(DwnConstant.maxDataSizeAllowedToBeEncoded +1)
        });
        const writeReply = await dwn.processMessage(alice.did, message, { dataStream });
        expect(writeReply.status.code).toBe(202);

        // testing RecordsRead
        const recordsRead = await RecordsRead.create({
          filter: {
            recordId: message.recordId,
          },
          signer: Jws.createSigner(alice)
        });

        const readReply = await dwn.processMessage(alice.did, recordsRead.message);
        expect(readReply.status.code).toBe(410);
        expect(readReply.status.detail).toBe('Record data not available');
        // The reply should include the recordsWrite envelope so the client can try another endpoint
        expect((readReply as any).entry?.recordsWrite).toBeDefined();
        expect((readReply as any).entry?.recordsWrite.recordId).toBe(message.recordId);
      });

      describe('data from encodedData', () => {
        it('should not get data from DataStore if encodedData exists', async () => {
          const alice = await TestDataGenerator.generateDidKeyPersona();
          await TestDataGenerator.installDefaultTestModule(dwn, alice);

          //since the data is at the threshold it will be returned from the messageStore in the `encodedData` field.
          const { message, dataStream, dataBytes } = await TestDataGenerator.generateRecordsWrite({
            author : alice,
            data   : TestDataGenerator.randomBytes(DwnConstant.maxDataSizeAllowedToBeEncoded)
          });

          const writeReply = await dwn.processMessage(alice.did, message, { dataStream });
          expect(writeReply.status.code).toBe(202);

          const recordRead = await RecordsRead.create({
            filter: {
              recordId: message.recordId,
            },
            signer: Jws.createSigner(alice)
          });

          const dataStoreGet = sinon.spy(dataStore, 'get');

          const recordsReadResponse = await dwn.processMessage(alice.did, recordRead.message);
          expect(recordsReadResponse.status.code).toBe(200);
          expect(recordsReadResponse.entry!.recordsWrite).toBeDefined();
          expect(recordsReadResponse.entry!.data!).toBeDefined();
          sinon.assert.notCalled(dataStoreGet);

          const readData = await DataStream.toBytes(recordsReadResponse.entry!.data!);
          expect(readData).toEqual(dataBytes);
        });

        it('should get data from DataStore if encodedData does not exist', async () => {
          const alice = await TestDataGenerator.generateDidKeyPersona();
          await TestDataGenerator.installDefaultTestModule(dwn, alice);

          //since the data is over the threshold it will not be returned from the messageStore in the `encodedData` field.
          const { message, dataStream, dataBytes } = await TestDataGenerator.generateRecordsWrite({
            author : alice,
            data   : TestDataGenerator.randomBytes(DwnConstant.maxDataSizeAllowedToBeEncoded +1)
          });

          const writeReply = await dwn.processMessage(alice.did, message, { dataStream });
          expect(writeReply.status.code).toBe(202);

          const recordRead = await RecordsRead.create({
            filter: {
              recordId: message.recordId,
            },
            signer: Jws.createSigner(alice)
          });

          const dataStoreGet = sinon.spy(dataStore, 'get');

          const recordsReadResponse = await dwn.processMessage(alice.did, recordRead.message);
          expect(recordsReadResponse.status.code).toBe(200);
          expect(recordsReadResponse.entry!.recordsWrite).toBeDefined();
          expect(recordsReadResponse.entry!.data!).toBeDefined();
          sinon.assert.calledOnce(dataStoreGet);

          const readData = await DataStream.toBytes(recordsReadResponse.entry!.data!);
          expect(readData).toEqual(dataBytes);
        });
      });

      describe('inlineDataOnly', () => {
        it('should return inline encodedData without streaming or mutating stored message for <= 30 KB records', async () => {
          const alice = await TestDataGenerator.generateDidKeyPersona();
          await TestDataGenerator.installDefaultTestModule(dwn, alice);

          const initialBytes = TestDataGenerator.randomBytes(128);
          const initialWrite = await TestDataGenerator.generateRecordsWrite({
            author : alice,
            data   : initialBytes,
          });
          expect((await dwn.processMessage(alice.did, initialWrite.message, { dataStream: initialWrite.dataStream })).status.code).toBe(202);

          // Update the record to the exact upper inline boundary so we verify both
          // `DwnConstant.maxDataSizeAllowedToBeEncoded` active reads and `initialWrite` detachment.
          const updatedBytes = TestDataGenerator.randomBytes(DwnConstant.maxDataSizeAllowedToBeEncoded);
          const updatedWrite = await TestDataGenerator.generateFromRecordsWrite({
            author        : alice,
            existingWrite : initialWrite.recordsWrite,
            data          : updatedBytes,
          });
          expect((await dwn.processMessage(alice.did, updatedWrite.message, { dataStream: updatedWrite.dataStream })).status.code).toBe(202);

          let returnedCandidate: RecordsQueryReplyEntry | undefined;
          const originalQuery = messageStore.query.bind(messageStore);
          sinon.stub(messageStore, 'query').callsFake(async (...args) => {
            const result = await originalQuery(...args);
            if (returnedCandidate === undefined && result.messages.length === 1) {
              returnedCandidate = result.messages[0] as RecordsQueryReplyEntry;
            }
            return result;
          });
          const dataStoreGet = sinon.spy(dataStore, 'get');

          const recordsRead = await RecordsRead.create({
            filter : { recordId: initialWrite.message.recordId },
            signer : Jws.createSigner(alice),
          });
          const options: RecordsReadMessageOptions = { inlineDataOnly: true };
          const readReply = await dwn.processMessage(alice.did, recordsRead.message, options);

          const expectedEncodedData = Encoder.bytesToBase64Url(updatedBytes);
          expect(readReply.status.code).toBe(200);
          expect(readReply.entry?.recordsWrite).toEqual(updatedWrite.message);
          expect('encodedData' in readReply.entry!.recordsWrite!).toBe(false);
          expect(readReply.entry?.initialWrite).toEqual(initialWrite.message);
          expect('encodedData' in readReply.entry!.initialWrite!).toBe(false);
          expect(readReply.entry?.encodedData).toBe(expectedEncodedData);
          expect(readReply.entry?.data).toBeUndefined();
          expect(returnedCandidate?.encodedData).toBe(expectedEncodedData);
          sinon.assert.notCalled(dataStoreGet);
        });

        it('should return 404 tombstone without encodedData or data when inlineDataOnly is true', async () => {
          const alice = await TestDataGenerator.generateDidKeyPersona();
          await TestDataGenerator.installDefaultTestModule(dwn, alice);

          const initialWrite = await TestDataGenerator.generateRecordsWrite({
            author : alice,
            data   : TestDataGenerator.randomBytes(64),
          });
          expect((await dwn.processMessage(alice.did, initialWrite.message, { dataStream: initialWrite.dataStream })).status.code).toBe(202);

          const recordsDelete = await RecordsDelete.create({
            recordId : initialWrite.message.recordId,
            signer   : Jws.createSigner(alice),
          });
          expect((await dwn.processMessage(alice.did, recordsDelete.message)).status.code).toBe(202);

          const dataStoreGet = sinon.spy(dataStore, 'get');
          const recordsRead = await RecordsRead.create({
            filter : { recordId: initialWrite.message.recordId },
            signer : Jws.createSigner(alice),
          });
          const readReply = await dwn.processMessage(alice.did, recordsRead.message, { inlineDataOnly: true });

          expect(readReply.status.code).toBe(404);
          expect(readReply.entry?.recordsDelete).toEqual(recordsDelete.message);
          expect(readReply.entry?.initialWrite).toEqual(initialWrite.message);
          expect('encodedData' in readReply.entry!.initialWrite!).toBe(false);
          expect(readReply.entry?.encodedData).toBeUndefined();
          expect('encodedData' in readReply.entry!).toBe(false);
          expect(readReply.entry?.data).toBeUndefined();
          sinon.assert.notCalled(dataStoreGet);
        });

        it('should return empty string encodedData for 0-byte records when inlineDataOnly is true', async () => {
          const alice = await TestDataGenerator.generateDidKeyPersona();
          await TestDataGenerator.installDefaultTestModule(dwn, alice);

          const { message, dataStream } = await TestDataGenerator.generateRecordsWrite({
            author : alice,
            data   : new Uint8Array(0),
          });
          expect((await dwn.processMessage(alice.did, message, { dataStream })).status.code).toBe(202);

          const dataStoreGet = sinon.spy(dataStore, 'get');
          const recordsRead = await RecordsRead.create({
            filter : { recordId: message.recordId },
            signer : Jws.createSigner(alice),
          });
          const readReply = await dwn.processMessage(alice.did, recordsRead.message, { inlineDataOnly: true });

          expect(readReply.status.code).toBe(200);
          expect(readReply.entry?.recordsWrite).toEqual(message);
          expect('encodedData' in readReply.entry!.recordsWrite!).toBe(false);
          expect(readReply.entry?.encodedData).toBe('');
          expect(readReply.entry?.data).toBeUndefined();
          sinon.assert.notCalled(dataStoreGet);
        });

        it('should omit encodedData and data and skip DataStore.get for > 30 KB records when inlineDataOnly is true', async () => {
          const alice = await TestDataGenerator.generateDidKeyPersona();
          await TestDataGenerator.installDefaultTestModule(dwn, alice);

          const { message, dataStream } = await TestDataGenerator.generateRecordsWrite({
            author : alice,
            data   : TestDataGenerator.randomBytes(DwnConstant.maxDataSizeAllowedToBeEncoded + 1),
          });
          expect((await dwn.processMessage(alice.did, message, { dataStream })).status.code).toBe(202);

          const dataStoreGet = sinon.spy(dataStore, 'get');
          const recordsRead = await RecordsRead.create({
            filter : { recordId: message.recordId },
            signer : Jws.createSigner(alice),
          });
          const readReply = await dwn.processMessage(alice.did, recordsRead.message, { inlineDataOnly: true });

          expect(readReply.status.code).toBe(200);
          expect(readReply.entry?.recordsWrite).toEqual(message);
          expect(readReply.entry?.encodedData).toBeUndefined();
          expect('encodedData' in readReply.entry!).toBe(false);
          expect(readReply.entry?.data).toBeUndefined();
          sinon.assert.notCalled(dataStoreGet);
        });

        it('should preserve includeReplicationSupport early return without entry.encodedData or entry.data when inlineDataOnly is true', async () => {
          const owner = await TestDataGenerator.generateDidKeyPersona();
          const reader = await TestDataGenerator.generateDidKeyPersona();
          const module = `http://inline-support-${crypto.randomUUID()}.xyz`;
          const definition: ModuleDefinition = {
            module,
            published : true,
            types     : { thread: {}, participant: {}, note: {} },
            structure : {
              thread: {
                participant: {
                  $role    : true,
                  $actions : [{ role: 'thread/participant', can: ['read'] }],
                },
                note: {
                  $actions: [{ role: 'thread/participant', can: ['read'] }],
                },
              },
            },
          };
          const configure = await ModulesConfigure.create({ definition, signer: Jws.createSigner(owner) });
          expect((await dwn.processMessage(owner.did, configure.message)).status.code).toBe(202);

          const threadData = Encoder.stringToBytes('thread');
          const threadWrite = await RecordsWrite.create({
            data       : threadData,
            dataFormat : 'text/plain',
            module,
            modulePath : 'thread',
            signer     : Jws.createSigner(owner),
          });
          expect((await dwn.processMessage(owner.did, threadWrite.message, { dataStream: DataStream.fromBytes(threadData) })).status.code).toBe(202);

          const roleData = Encoder.stringToBytes('participant');
          const roleWrite = await RecordsWrite.create({
            data            : roleData,
            dataFormat      : 'text/plain',
            parentContextId : threadWrite.message.contextId,
            module,
            modulePath      : 'thread/participant',
            recipient       : reader.did,
            signer          : Jws.createSigner(owner),
          });
          expect((await dwn.processMessage(owner.did, roleWrite.message, { dataStream: DataStream.fromBytes(roleData) })).status.code).toBe(202);

          const noteData = Encoder.stringToBytes('small-note');
          const noteWrite = await RecordsWrite.create({
            data            : noteData,
            dataFormat      : 'text/plain',
            parentContextId : threadWrite.message.contextId,
            module,
            modulePath      : 'thread/note',
            signer          : Jws.createSigner(owner),
          });
          expect((await dwn.processMessage(owner.did, noteWrite.message, { dataStream: DataStream.fromBytes(noteData) })).status.code).toBe(202);

          const dataStoreGet = sinon.spy(dataStore, 'get');
          const recordsRead = await RecordsRead.create({
            filter                    : { recordId: noteWrite.message.recordId },
            includeReplicationSupport : true,
            moduleRole                : 'thread/participant',
            signer                    : Jws.createSigner(reader),
          });
          const readReply = await dwn.processMessage(owner.did, recordsRead.message, { inlineDataOnly: true });

          expect(readReply.status.code).toBe(200);
          expect(readReply.roleRecordId).toBe(roleWrite.message.recordId);
          expect(readReply.support?.length).toBeGreaterThan(0);
          expect(readReply.entry?.recordsWrite).toEqual(noteWrite.message);
          expect('encodedData' in readReply.entry!.recordsWrite!).toBe(false);
          expect(readReply.entry?.encodedData).toBeUndefined();
          expect('encodedData' in readReply.entry!).toBe(false);
          expect(readReply.entry?.data).toBeUndefined();
          sinon.assert.notCalled(dataStoreGet);
        });

        it('should thread inlineDataOnly through publicAudience reads for small and large records', async () => {
          const alice = await TestDataGenerator.generateDidKeyPersona();
          const helpers = createPublicAudienceDwnHelpers(dwn);
          const setup = await setupNotesdPublicAudienceNotebook(dwn, alice);
          const page = await helpers.admitPage(alice, {
            author          : alice,
            definition      : setup.definition,
            modulePath      : 'notebook/page',
            parentContextId : setup.notebook.contextId,
            roleAudiences   : setup.roleAudiences,
          });
          const smallDelta = await helpers.admitMember(alice, {
            author        : alice,
            definition    : setup.definition,
            modulePath    : 'notebook/page/delta',
            parentPage    : page.message,
            plaintext     : Encoder.stringToBytes('inline-public-delta'),
            roleAudiences : setup.roleAudiences,
          });
          const largeAttachment = await helpers.admitMember(alice, {
            author        : alice,
            definition    : setup.definition,
            modulePath    : 'notebook/page/attachment',
            parentPage    : page.message,
            plaintext     : TestDataGenerator.randomBytes(DwnConstant.maxDataSizeAllowedToBeEncoded + 64),
            roleAudiences : setup.roleAudiences,
          });
          await helpers.publishPage(alice, page.message);

          const dataStoreGet = sinon.spy(dataStore, 'get');

          const smallRead = await RecordsRead.create({
            filter: {
              module     : NOTESD_PUBLIC_AUDIENCE_MODULE_URI,
              modulePath : 'notebook/page/delta',
              parentId   : page.message.recordId,
              recordId   : smallDelta.message.recordId,
            },
            publicAudience: true,
          });
          const smallReply = await dwn.processMessage(alice.did, smallRead.message, { inlineDataOnly: true });
          expect(smallReply.status.code).toBe(200);
          expect(smallReply.entry?.recordsWrite).toEqual(smallDelta.message);
          expect('encodedData' in smallReply.entry!.recordsWrite!).toBe(false);
          expect(smallReply.entry?.encodedData).toBe(Encoder.bytesToBase64Url(smallDelta.ciphertext));
          expect(smallReply.entry?.data).toBeUndefined();
          sinon.assert.notCalled(dataStoreGet);

          const largeRead = await RecordsRead.create({
            filter: {
              module     : NOTESD_PUBLIC_AUDIENCE_MODULE_URI,
              modulePath : 'notebook/page/attachment',
              parentId   : page.message.recordId,
              recordId   : largeAttachment.message.recordId,
            },
            publicAudience: true,
          });
          const largeReply = await dwn.processMessage(alice.did, largeRead.message, { inlineDataOnly: true });
          expect(largeReply.status.code).toBe(200);
          expect(largeReply.entry?.recordsWrite).toEqual(largeAttachment.message);
          expect(largeReply.entry?.encodedData).toBeUndefined();
          expect('encodedData' in largeReply.entry!).toBe(false);
          expect(largeReply.entry?.data).toBeUndefined();
          sinon.assert.notCalled(dataStoreGet);

          // Default (inlineDataOnly omitted) still streams publicAudience data.
          const defaultSmallReply = await dwn.processMessage(alice.did, smallRead.message);
          expect(defaultSmallReply.status.code).toBe(200);
          expect(defaultSmallReply.entry?.encodedData).toBeUndefined();
          expect(await DataStream.toBytes(defaultSmallReply.entry!.data!)).toEqual(smallDelta.ciphertext);
        });

        it('should preserve streaming and 410 behavior when inlineDataOnly is omitted or false', async () => {
          const alice = await TestDataGenerator.generateDidKeyPersona();
          await TestDataGenerator.installDefaultTestModule(dwn, alice);

          const smallWrite = await TestDataGenerator.generateRecordsWrite({
            author : alice,
            data   : TestDataGenerator.randomBytes(64),
          });
          expect((await dwn.processMessage(alice.did, smallWrite.message, { dataStream: smallWrite.dataStream })).status.code).toBe(202);

          const largeWrite = await TestDataGenerator.generateRecordsWrite({
            author : alice,
            data   : TestDataGenerator.randomBytes(DwnConstant.maxDataSizeAllowedToBeEncoded + 1),
          });
          expect((await dwn.processMessage(alice.did, largeWrite.message, { dataStream: largeWrite.dataStream })).status.code).toBe(202);

          const smallRead = await RecordsRead.create({
            filter : { recordId: smallWrite.message.recordId },
            signer : Jws.createSigner(alice),
          });
          for (const options of [undefined, { inlineDataOnly: false }] as Array<RecordsReadMessageOptions | undefined>) {
            const reply = await dwn.processMessage(alice.did, smallRead.message, options);
            expect(reply.status.code).toBe(200);
            expect(reply.entry?.encodedData).toBeUndefined();
            expect(reply.entry?.data).toBeDefined();
            expect(await DataStream.toBytes(reply.entry!.data!)).toEqual(smallWrite.dataBytes);
          }

          const dataStoreGetStub = sinon.stub(dataStore, 'get').resolves(undefined);
          const largeRead = await RecordsRead.create({
            filter : { recordId: largeWrite.message.recordId },
            signer : Jws.createSigner(alice),
          });
          for (const options of [undefined, { inlineDataOnly: false }] as Array<RecordsReadMessageOptions | undefined>) {
            const reply = await dwn.processMessage(alice.did, largeRead.message, options);
            expect(reply.status.code).toBe(410);
            expect(reply.status.detail).toBe('Record data not available');
            expect(reply.entry?.recordsWrite).toEqual(largeWrite.message);
            expect(reply.entry?.encodedData).toBeUndefined();
            expect(reply.entry?.data).toBeUndefined();
          }
          expect(dataStoreGetStub.callCount).toBe(2);

          // Confirm inlineDataOnly: true on the same missing-blob record returns 200 without invoking DataStore.get.
          const inlineLargeReply = await dwn.processMessage(alice.did, largeRead.message, { inlineDataOnly: true });
          expect(inlineLargeReply.status.code).toBe(200);
          expect(inlineLargeReply.entry?.recordsWrite).toEqual(largeWrite.message);
          expect(inlineLargeReply.entry?.encodedData).toBeUndefined();
          expect(inlineLargeReply.entry?.data).toBeUndefined();
          expect(dataStoreGetStub.callCount).toBe(2);
        });
      });

      describe('encryption scenarios', () => {
        it('should only be able to decrypt record with a correct derived private key  - `modules` derivation scheme', async () => {
          // scenario: Bob writes into Alice's DWN an encrypted "email", alice is able to decrypt it

          // creating Alice and Bob persona and setting up a stub DID resolver
          const alice = await TestDataGenerator.generatePersona();
          const bob = await TestDataGenerator.generatePersona();
          TestStubGenerator.stubDidResolver(didResolver, [alice, bob]);

          // Alice configures email module with encryption
          const moduleDefinition = structuredClone(emailModuleDefinition) as ModuleDefinition;
          moduleDefinition.types.email.encryptionRequired = true;
          const encryptedModuleDefinition = await Modules.deriveAndInjectPublicEncryptionKeys(
            moduleDefinition, TestDataGenerator.createModulePathKeyDeriver(alice.keyId, alice.encryptionKeyPair.privateJwk)
          );
          const modulesConfigure = await TestDataGenerator.generateModulesConfigure({
            author           : alice,
            moduleDefinition : encryptedModuleDefinition
          });

          const modulesConfigureReply = await dwn.processMessage(alice.did, modulesConfigure.message);
          expect(modulesConfigureReply.status.code).toBe(202);

          // Bob queries for Alice's email module definition
          const modulesQuery = await ModulesQuery.create({
            filter: { module: emailModuleDefinition.module }
          });
          const modulesQueryReply = await dwn.processMessage(alice.did, modulesQuery.message);
          const modulesConfigureMessageReceived = modulesQueryReply.entries![0] as ModulesConfigureMessage;

          // Bob verifies that the email module definition is authored by Alice
          await authenticate(modulesConfigureMessageReceived.authorization, didResolver);
          const modulesConfigureFetched = await ModulesConfigure.parse(modulesConfigureMessageReceived);
          expect(modulesConfigureFetched.author).toBe(alice.did);

          // Bob encrypts his email to Alice with a randomly generated symmetric key
          const bobMessageBytes = TestDataGenerator.randomBytes(100);
          const dataEncryptionInitializationVector = TestDataGenerator.randomBytes(16);
          const dataEncryptionKey = TestDataGenerator.randomBytes(32);
          const bobMessageEncryptedBytes = await Encryption.encrypt(
            ContentEncryptionAlgorithm.A256CTR, dataEncryptionKey, dataEncryptionInitializationVector, bobMessageBytes
          );

          // Bob generates an encrypted RecordsWrite,
          // the public encryption key designated by Alice is used to encrypt the symmetric key Bob generated above
          const publicJwk = modulesConfigureFetched.message.descriptor.definition.structure.email.$keyAgreement?.publicKeyJwk;
          expect(publicJwk).toBeDefined();
          const encryptionInput: EncryptionInput = {
            initializationVector : dataEncryptionInitializationVector,
            key                  : dataEncryptionKey,
            keyEncryptionInputs  : [{
              algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
              keyId            : await Encryption.getKeyId(publicJwk!),
              publicKey        : publicJwk!,
              derivationScheme : KeyDerivationScheme.ModulePath
            }]
          };

          const { message, dataStream } = await TestDataGenerator.generateRecordsWrite(
            {
              author     : bob,
              module     : moduleDefinition.module,
              modulePath : 'email', // this comes from `types` in module definition
              schema     : moduleDefinition.types.email.schema,
              dataFormat : moduleDefinition.types.email.dataFormats![0],
              data       : bobMessageEncryptedBytes,
              encryptionInput
            }
          );

          // Bob writes the encrypted email to Alice's DWN
          const bobWriteReply = await dwn.processMessage(alice.did, message, { dataStream });
          expect(bobWriteReply.status.code).toBe(202);

          // Alice reads the encrypted email
          // assume Alice already made query to get the `recordId` of the email
          const recordsRead = await RecordsRead.create({
            filter: {
              recordId: message.recordId,
            },
            signer: Jws.createSigner(alice)
          });
          const readReply = await dwn.processMessage(alice.did, recordsRead.message);
          expect(readReply.status.code).toBe(200);

          // test that Alice is able decrypt the encrypted email from Bob using the root key
          const rootPrivateKey: DerivedPrivateJwk = {
            rootKeyId         : alice.keyId,
            derivationScheme  : KeyDerivationScheme.ModulePath,
            derivedPrivateKey : alice.encryptionKeyPair.privateJwk
          };

          const fetchedRecordsWrite = readReply.entry!.recordsWrite!;
          const cipherStream = readReply.entry!.data!;

          const plaintextDataStream = await Records.decrypt(fetchedRecordsWrite, TestDataGenerator.createKeyDecrypter(rootPrivateKey), cipherStream);
          const plaintextBytes = await DataStream.toBytes(plaintextDataStream);
          expect(ArrayUtility.byteArraysEqual(plaintextBytes, bobMessageBytes)).toBe(true);

          // test that a correct derived key is able decrypt the encrypted email from Bob
          const readReply2 = await dwn.processMessage(alice.did, recordsRead.message);
          expect(readReply2.status.code).toBe(200);

          const relativeDescendantDerivationPath = Records.constructKeyDerivationPath(KeyDerivationScheme.ModulePath, fetchedRecordsWrite);
          const derivedPrivateKey: DerivedPrivateJwk
            = await TestDataGenerator.deriveDescendantPrivateKey(rootPrivateKey, relativeDescendantDerivationPath);

          const fetchedRecordsWrite2 = readReply2.entry!.recordsWrite!;
          const cipherStream2 = readReply2.entry!.data!;
          const derivedKeyDecrypter = TestDataGenerator.createKeyDecrypter(derivedPrivateKey);
          const plaintextDataStream2 = await Records.decrypt(fetchedRecordsWrite2, derivedKeyDecrypter, cipherStream2);
          const plaintextBytes2 = await DataStream.toBytes(plaintextDataStream2);
          expect(ArrayUtility.byteArraysEqual(plaintextBytes2, bobMessageBytes)).toBe(true);

          // test unable to decrypt the message if derived key has an unexpected path
          const invalidDerivationPath = [KeyDerivationScheme.ModulePath, moduleDefinition.module, 'invalidContextId'];
          const inValidDescendantPrivateKey: DerivedPrivateJwk
            = await TestDataGenerator.deriveDescendantPrivateKey(rootPrivateKey, invalidDerivationPath);
          const invalidDescendantKeyDecrypter = TestDataGenerator.createKeyDecrypter(inValidDescendantPrivateKey);
          await expect(
            Records.decrypt(fetchedRecordsWrite, invalidDescendantKeyDecrypter, DataStream.fromBytes(bobMessageEncryptedBytes))
          ).rejects.toThrow(DwnErrorCode.RecordsInvalidAncestorKeyDerivationSegment);

          // test unable to decrypt the message if no derivation scheme used by the message matches the scheme used by the given private key
          const privateKeyWithMismatchingDerivationScheme: DerivedPrivateJwk = {
            rootKeyId         : alice.keyId,
            derivationScheme  : 'scheme-that-is-not-module-path' as any,
            derivedPrivateKey : alice.encryptionKeyPair.privateJwk
          };
          const mismatchingSchemeKeyDecrypter = TestDataGenerator.createKeyDecrypter(privateKeyWithMismatchingDerivationScheme);
          await expect(
            Records.decrypt(fetchedRecordsWrite, mismatchingSchemeKeyDecrypter, DataStream.fromBytes(bobMessageEncryptedBytes))
          ).rejects.toThrow(DwnErrorCode.RecordsDecryptUnsupportedKeyDerivationScheme);

          // test unable to decrypt the message if the given private key cannot derive a matching public key ID
          const privateKeyWithMismatchingKeyId: DerivedPrivateJwk = {
            rootKeyId         : bob.keyId,
            derivationScheme  : KeyDerivationScheme.ModulePath,
            derivedPrivateKey : bob.encryptionKeyPair.privateJwk
          };
          const mismatchingKeyIdDecrypter = TestDataGenerator.createKeyDecrypter(privateKeyWithMismatchingKeyId);
          await expect(
            Records.decrypt(fetchedRecordsWrite, mismatchingKeyIdDecrypter, DataStream.fromBytes(bobMessageEncryptedBytes))
          ).rejects.toThrow(DwnErrorCode.RecordsDecryptNoMatchingKeyEncryptedFound);
        });
      });
    });

    it('should return 401 if signature check fails', async () => {
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const recordsRead = await RecordsRead.create({
        filter: {
          recordId: 'any-id',
        },
        signer: Jws.createSigner(alice)
      });

      // setting up a stub did resolver & message store
      // intentionally not supplying the public key so a different public key is generated to simulate invalid signature
      const mismatchingPersona = await TestDataGenerator.generatePersona({ did: alice.did, keyId: alice.keyId });
      const didResolver = TestStubGenerator.createDidResolverStub(mismatchingPersona);
      const messageStoreStub = sinon.createStubInstance(MessageStoreLevel);
      const dataStoreStub = sinon.createStubInstance(DataStoreLevel);

      const recordsReadHandler = new RecordsReadHandler({
        didResolver, messageStore          : messageStoreStub, dataStore             : dataStoreStub,
        validationStateReader : createTestValidationStateReader({ messageStore: messageStoreStub, dataStore: dataStoreStub }),
      });
      const reply = await recordsReadHandler.handle({ tenant: alice.did, message: recordsRead.message });
      expect(reply.status.code).toBe(401);
    });

    it('should return 400 if fail parsing the message', async () => {
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const recordsRead = await RecordsRead.create({
        filter: {
          recordId: 'any-id',
        },
        signer: Jws.createSigner(alice)
      });

      // setting up a stub method resolver & message store
      const messageStoreStub = sinon.createStubInstance(MessageStoreLevel);
      const dataStoreStub = sinon.createStubInstance(DataStoreLevel);

      const recordsReadHandler = new RecordsReadHandler({
        didResolver, messageStore          : messageStoreStub, dataStore             : dataStoreStub,
        validationStateReader : createTestValidationStateReader({ messageStore: messageStoreStub, dataStore: dataStoreStub }),
      });

      // stub the `parse()` function to throw an error
      sinon.stub(RecordsRead, 'parse').throws('anyError');
      const reply = await recordsReadHandler.handle({ tenant: alice.did, message: recordsRead.message });

      expect(reply.status.code).toBe(400);
    });
  });
}
