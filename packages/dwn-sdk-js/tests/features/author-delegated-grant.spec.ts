import type { DidResolver } from '@enbox/dids';
import type { RecordsWriteMessage } from '../../src/types/records-types.js';
import type { DataStore, MessageStore, PermissionScope, ResumableTaskStore } from '../../src/index.js';
import type { EventLog, SubscriptionMessage } from '../../src/types/subscriptions.js';

import emailModuleDefinition from '../vectors/module-definitions/email.json' with { type: 'json' };
import messageModuleDefinition from '../vectors/module-definitions/message.json' with { type: 'json' };
import sinon from 'sinon';
import threadRoleModuleDefinition from '../vectors/module-definitions/thread-role.json' with { type: 'json' };

import { base64url } from 'multiformats/bases/base64';
import { DataStream } from '../../src/utils/data-stream.js';
import { Dwn } from '../../src/dwn.js';
import { DwnErrorCode } from '../../src/core/dwn-error.js';
import { Jws } from '../../src/utils/jws.js';
import { PermissionGrant } from '../../src/modules/permission-grant.js';
import { Poller } from '../utils/poller.js';
import { RecordsWrite } from '../../src/interfaces/records-write.js';
import { TestDataGenerator } from '../utils/test-data-generator.js';
import { TestEventLog } from '../test-event-stream.js';
import { TestStores } from '../test-stores.js';
import { Time } from '../../src/utils/time.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { DidKey, UniversalResolver } from '@enbox/dids';
import { DwnInterfaceName, DwnMethodName, Encoder, Message, PermissionsModule, RecordsDelete, RecordsQuery, RecordsRead, RecordsSubscribe } from '../../src/index.js';


export function testAuthorDelegatedGrant(): void {
  describe('author delegated grant', () => {
    let didResolver: DidResolver;
    let messageStore: MessageStore;
    let dataStore: DataStore;
    let resumableTaskStore: ResumableTaskStore;
    let eventLog: EventLog;
    let dwn: Dwn;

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
      sinon.restore(); // wipe all previous stubs/spies/mocks/fakes

      // clean up before each test rather than after so that a test does not depend on other tests to do the clean up
      await messageStore.clear();
      await dataStore.clear();
      await resumableTaskStore.clear();
    });

    afterAll(async () => {
      await dwn.close();
    });

    describe('ModulesConfigure', () => {
      it('should allow author-delegated grant to configure modules', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        const bob = await TestDataGenerator.generateDidKeyPersona();

        // Alice grants Bob ability to configure any module, bob will use it to configure the email module
        const scope: PermissionScope = {
          interface : DwnInterfaceName.Modules,
          method    : DwnMethodName.Configure,
        };

        const grantToBob = await PermissionsModule.createGrant({
          delegated   : true, // this is a delegated grant
          dateExpires : Time.createOffsetTimestamp({ seconds: 100 }),
          description : 'Allow Bob to configure the email module',
          grantedTo   : bob.did,
          scope,
          signer      : Jws.createSigner(alice)
        });

        // Bob attempts to configure a module
        const moduleConfigure = await TestDataGenerator.generateModulesConfigure({
          delegatedGrant   : grantToBob.dataEncodedMessage,
          author           : bob,
          moduleDefinition : emailModuleDefinition,
        });

        // Bob should be able to configure a module on behalf of alice
        const moduleConfigureReply = await dwn.processMessage(alice.did, moduleConfigure.message);
        expect(moduleConfigureReply.status.code).toBe(202);

        // verify the module configure message was processed
        const modulesQuery = await TestDataGenerator.generateModulesQuery({
          author : alice,
          filter : { module: emailModuleDefinition.module }
        });

        const { status, entries } = await dwn.processMessage(alice.did, modulesQuery.message);
        expect(status.code).toBe(200);
        expect(entries).toHaveLength(1);

        const fetchedModuleConfigure = entries![0];
        expect(fetchedModuleConfigure.descriptor.definition).toEqual(emailModuleDefinition);

        // author should be alice
        const author = Message.getAuthor(fetchedModuleConfigure);
        expect(author).toBe(alice.did);

        const signer = Message.getSigner(fetchedModuleConfigure);
        expect(signer).toBe(bob.did);
      });

      it('should allow author-delegated grant to configure a specific module', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        const bob = await TestDataGenerator.generateDidKeyPersona();

        // Alice grants Bob to configure the email module
        const scope: PermissionScope = {
          interface : DwnInterfaceName.Modules,
          method    : DwnMethodName.Configure,
          module    : emailModuleDefinition.module,
        };

        const grantToBob = await PermissionsModule.createGrant({
          delegated   : true, // this is a delegated grant
          dateExpires : Time.createOffsetTimestamp({ seconds: 100 }),
          description : 'Allow Bob to configure the email module',
          grantedTo   : bob.did,
          scope,
          signer      : Jws.createSigner(alice)
        });

        // Bob attempts to configure a module
        const moduleConfigure = await TestDataGenerator.generateModulesConfigure({
          delegatedGrant   : grantToBob.dataEncodedMessage,
          author           : bob,
          moduleDefinition : emailModuleDefinition,
        });

        // Bob should be able to configure a module on behalf of alice
        const moduleConfigureReply = await dwn.processMessage(alice.did, moduleConfigure.message);
        expect(moduleConfigureReply.status.code).toBe(202);

        // verify the module configure message was processed
        const modulesQuery = await TestDataGenerator.generateModulesQuery({
          author : alice,
          filter : { module: emailModuleDefinition.module }
        });

        const { status, entries } = await dwn.processMessage(alice.did, modulesQuery.message);
        expect(status.code).toBe(200);
        expect(entries).toHaveLength(1);

        const fetchedModuleConfigure = entries![0];
        expect(fetchedModuleConfigure.descriptor.definition).toEqual(emailModuleDefinition);

        // author should be alice
        const author = Message.getAuthor(fetchedModuleConfigure);
        expect(author).toBe(alice.did);

        const signer = Message.getSigner(fetchedModuleConfigure);
        expect(signer).toBe(bob.did);

        // verify that bob cannot configure a different module
        const otherModuleDefinition = {
          ...emailModuleDefinition,
          module: 'https://example.com/module/otherModule'
        };

        const otherModuleConfigure = await TestDataGenerator.generateModulesConfigure({
          delegatedGrant   : grantToBob.dataEncodedMessage,
          author           : bob,
          moduleDefinition : otherModuleDefinition,
        });

        const otherModuleConfigureReply = await dwn.processMessage(alice.did, otherModuleConfigure.message);
        expect(otherModuleConfigureReply.status.code).toBe(401);
        expect(otherModuleConfigureReply.status.detail).toContain(DwnErrorCode.ModulesGrantAuthorizationScopeModuleMismatch);
      });

      it('should not allow a non-delegated grant to be used as an author-delegated grant', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        const bob = await TestDataGenerator.generateDidKeyPersona();

        // Without the check, Bob's configuration would be accepted as authored by Alice, the tenant.
        const nonDelegatedGrant = await PermissionsModule.createGrant({
          dateExpires : Time.createOffsetTimestamp({ seconds: 100 }),
          grantedTo   : bob.did,
          scope       : { interface: DwnInterfaceName.Modules, method: DwnMethodName.Configure },
          signer      : Jws.createSigner(alice)
        });
        const moduleConfigure = await TestDataGenerator.generateModulesConfigure({
          delegatedGrant   : nonDelegatedGrant.dataEncodedMessage,
          author           : bob,
          moduleDefinition : emailModuleDefinition,
        });

        const reply = await dwn.processMessage(alice.did, moduleConfigure.message);
        expect(reply.status.code).toBe(400);
        expect(reply.status.detail).toContain(DwnErrorCode.RecordsAuthorDelegatedGrantNotADelegatedGrant);
      });

      it('should reject ModulesConfigure messages with mismatched delegated grant signer, CID, or grant presence', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        const bob = await TestDataGenerator.generateDidKeyPersona();
        const carol = await TestDataGenerator.generateDidKeyPersona();

        const bobDelegatedGrant = await PermissionsModule.createGrant({
          dateExpires : Time.createOffsetTimestamp({ seconds: 100 }),
          delegated   : true,
          grantedTo   : bob.did,
          scope       : { interface: DwnInterfaceName.Modules, method: DwnMethodName.Configure },
          signer      : Jws.createSigner(alice),
        });
        const carolDelegatedGrant = await PermissionsModule.createGrant({
          dateExpires : Time.createOffsetTimestamp({ seconds: 100 }),
          delegated   : true,
          grantedTo   : carol.did,
          scope       : { interface: DwnInterfaceName.Modules, method: DwnMethodName.Configure },
          signer      : Jws.createSigner(alice),
        });

        // Carol signs using Bob's delegated grant -> grantedTo !== signer.
        const wrongSigner = await TestDataGenerator.generateModulesConfigure({
          delegatedGrant   : bobDelegatedGrant.dataEncodedMessage,
          author           : carol,
          moduleDefinition : emailModuleDefinition,
        });
        const wrongSignerReply = await dwn.processMessage(alice.did, wrongSigner.message);
        expect(wrongSignerReply.status.code).toBe(400);
        expect(wrongSignerReply.status.detail).toContain(DwnErrorCode.RecordsAuthorDelegatedGrantGrantedToAndOwnerSignatureMismatch);

        // Swap embedded grant after signing -> CID mismatch with signature payload's delegatedGrantId.
        const cidMismatch = await TestDataGenerator.generateModulesConfigure({
          delegatedGrant   : bobDelegatedGrant.dataEncodedMessage,
          author           : bob,
          moduleDefinition : emailModuleDefinition,
        });
        const otherBobGrant = await PermissionsModule.createGrant({
          dateExpires : Time.createOffsetTimestamp({ seconds: 200 }),
          delegated   : true,
          grantedTo   : bob.did,
          scope       : { interface: DwnInterfaceName.Modules, method: DwnMethodName.Configure },
          signer      : Jws.createSigner(alice),
        });
        cidMismatch.message.authorization.authorDelegatedGrant = otherBobGrant.dataEncodedMessage;
        const cidMismatchReply = await dwn.processMessage(alice.did, cidMismatch.message);
        expect(cidMismatchReply.status.code).toBe(400);
        expect(cidMismatchReply.status.detail).toContain(DwnErrorCode.RecordsAuthorDelegatedGrantCidMismatch);

        // Remove embedded grant while signature still carries delegatedGrantId -> existence mismatch.
        const missingGrant = await TestDataGenerator.generateModulesConfigure({
          delegatedGrant   : carolDelegatedGrant.dataEncodedMessage,
          author           : carol,
          moduleDefinition : emailModuleDefinition,
        });
        delete missingGrant.message.authorization.authorDelegatedGrant;
        const missingGrantReply = await dwn.processMessage(alice.did, missingGrant.message);
        expect(missingGrantReply.status.code).toBe(400);
        expect(missingGrantReply.status.detail).toContain(DwnErrorCode.RecordsAuthorDelegatedGrantAndIdExistenceMismatch);
      });
    });

    describe('RecordsWrite.parse()', () => {
      it('should throw if a message invokes a author-delegated grant (ID) but the author-delegated grant is not given', async () => {
        const alice = await TestDataGenerator.generatePersona();
        const bob = await TestDataGenerator.generatePersona();

        // Alice grants Bob to write as her for the chat module
        const scope: PermissionScope = {
          interface : DwnInterfaceName.Records,
          method    : DwnMethodName.Write,
          module    : 'chat'
        };
        const grantToBob = await PermissionsModule.createGrant({
          delegated   : true, // this is a delegated grant
          dateExpires : Time.createOffsetTimestamp({ seconds: 100 }),
          description : 'Allow Bob to write as me in chat module',
          grantedTo   : bob.did,
          scope,
          signer      : Jws.createSigner(alice)
        });

        // Bob creates a chat message invoking the delegated grant (ID) but does not include the author-delegated grant (we remove it below)
        const recordsWrite = await RecordsWrite.create({
          signer         : Jws.createSigner(bob),
          delegatedGrant : grantToBob.dataEncodedMessage,
          module         : 'http://test-module.xyz',
          modulePath     : 'testRecord',
          dataFormat     : 'application/octet-stream',
          data           : TestDataGenerator.randomBytes(10),
        });

        delete recordsWrite.message.authorization!.authorDelegatedGrant; // intentionally remove `authorDelegatedGrant`
        const parsePromise = RecordsWrite.parse(recordsWrite.message);

        await expect(parsePromise).rejects.toThrow(DwnErrorCode.RecordsAuthorDelegatedGrantAndIdExistenceMismatch);
      });

      it('should throw if a message includes an author-delegated grant but does not reference it in author signature', async () => {
        const alice = await TestDataGenerator.generatePersona();
        const bob = await TestDataGenerator.generatePersona();

        // Alice grants Bob to write as her for the chat module
        const scope: PermissionScope = {
          interface : DwnInterfaceName.Records,
          method    : DwnMethodName.Write,
          module    : 'chat'
        };
        const grantToBob = await PermissionsModule.createGrant({
          delegated   : true, // this is a delegated grant
          dateExpires : Time.createOffsetTimestamp({ seconds: 100 }),
          description : 'Allow Bob to write as me in chat module',
          grantedTo   : bob.did,
          scope,
          signer      : Jws.createSigner(alice)
        });

        // Bob attempts to sign as Alice by including an author-delegated grant
        // but does not reference the grant ID in author signature (we remove it below)
        const recordsWrite = await RecordsWrite.create({
          signer         : Jws.createSigner(bob),
          delegatedGrant : grantToBob.dataEncodedMessage,
          module         : 'http://test-module.xyz',
          modulePath     : 'testRecord',
          dataFormat     : 'application/octet-stream',
          data           : TestDataGenerator.randomBytes(10),
        });

        const authorSignaturePayloadCopy = { ...recordsWrite.signaturePayload };
        delete authorSignaturePayloadCopy.delegatedGrantId; // intentionally remove `delegatedGrantId` in author signature
        recordsWrite.message.authorization!.signature!.payload = Encoder.stringToBase64Url(JSON.stringify(authorSignaturePayloadCopy));
        const parsePromise = RecordsWrite.parse(recordsWrite.message);

        await expect(parsePromise).rejects.toThrow(DwnErrorCode.RecordsAuthorDelegatedGrantAndIdExistenceMismatch);
      });
    });

    it('should only allow correct entity invoking an author-delegated grant to write', async () => {
      // scenario:
      // 1. Alice creates a delegated grant for Device X and Device Y,
      // 2. Device X and Y can both use their grants to write a message to Bob's DWN as Alice
      // 3. Messages written by device X and Y should be considered to have been authored by Alice
      // 4. Carol should not be able to write a message as Alice using Device X's delegated grant
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const deviceX = await TestDataGenerator.generateDidKeyPersona();
      const deviceY = await TestDataGenerator.generateDidKeyPersona();
      const bob = await TestDataGenerator.generateDidKeyPersona();
      const carol = await TestDataGenerator.generateDidKeyPersona();

      // Bob has the message module installed
      const moduleDefinition = messageModuleDefinition;
      const module = moduleDefinition.module;
      const modulesConfig = await TestDataGenerator.generateModulesConfigure({
        author: bob,
        moduleDefinition
      });
      const moduleConfigureReply = await dwn.processMessage(bob.did, modulesConfig.message);
      expect(moduleConfigureReply.status.code).toBe(202);

      // Alice creates a delegated grant for device X and device Y
      const scope: PermissionScope = {
        interface : DwnInterfaceName.Records,
        method    : DwnMethodName.Write,
        module
      };

      const deviceXGrant = await PermissionsModule.createGrant({
        delegated   : true, // this is a delegated grant
        dateExpires : Time.createOffsetTimestamp({ seconds: 100 }),
        grantedTo   : deviceX.did,
        scope       : scope,
        signer      : Jws.createSigner(alice)
      });

      const deviceYGrant = await PermissionsModule.createGrant({
        delegated   : true, // this is a delegated grant
        dateExpires : Time.createOffsetTimestamp({ seconds: 100 }),
        grantedTo   : deviceY.did,
        scope       : scope,
        signer      : Jws.createSigner(alice)
      });

      // generate a `RecordsWrite` message from device X and write to Bob's DWN
      const deviceXData = new TextEncoder().encode('message from device X');
      const deviceXDataStream = DataStream.fromBytes(deviceXData);
      const messageByDeviceX = await RecordsWrite.create({
        signer         : Jws.createSigner(deviceX),
        delegatedGrant : deviceXGrant.dataEncodedMessage,
        module,
        modulePath     : 'message', // this comes from `types` in module definition
        schema         : moduleDefinition.types.message.schema,
        dataFormat     : moduleDefinition.types.message.dataFormats[0],
        data           : deviceXData
      });

      const deviceXWriteReply = await dwn.processMessage(bob.did, messageByDeviceX.message, { dataStream: deviceXDataStream });
      expect(deviceXWriteReply.status.code).toBe(202);

      // verify the message by device X got written to Bob's DWN, AND Alice is the logical author
      const recordsQueryByBob = await TestDataGenerator.generateRecordsQuery({
        author : bob,
        filter : { module }
      });
      const bobRecordsQueryReply = await dwn.processMessage(bob.did, recordsQueryByBob.message);
      expect(bobRecordsQueryReply.status.code).toBe(200);
      expect(bobRecordsQueryReply.entries).toHaveLength(1);

      const fetchedDeviceXWriteEntry = bobRecordsQueryReply.entries![0];
      expect(fetchedDeviceXWriteEntry.encodedData).toBe(base64url.baseEncode(deviceXData));

      const fetchedDeviceXWrite = await RecordsWrite.parse(fetchedDeviceXWriteEntry);
      expect(fetchedDeviceXWrite.author).toBe(alice.did);

      // generate a new message by device Y updating the existing record device X created, and write to Bob's DWN
      const deviceYData = new TextEncoder().encode('message from device Y');
      const deviceYDataStream = DataStream.fromBytes(deviceYData);
      const messageByDeviceY = await RecordsWrite.createFrom({
        recordsWriteMessage : fetchedDeviceXWrite.message,
        data                : deviceYData,
        signer              : Jws.createSigner(deviceY),
        delegatedGrant      : deviceYGrant.dataEncodedMessage,
      });

      const deviceYWriteReply = await dwn.processMessage(bob.did, messageByDeviceY.message, { dataStream: deviceYDataStream });
      expect(deviceYWriteReply.status.code).toBe(202);

      // verify the message by device Y got written to Bob's DWN, AND Alice is the logical author
      const bobRecordsQueryReply2 = await dwn.processMessage(bob.did, recordsQueryByBob.message);
      expect(bobRecordsQueryReply2.status.code).toBe(200);
      expect(bobRecordsQueryReply2.entries).toHaveLength(1);

      const fetchedDeviceYWriteEntry = bobRecordsQueryReply2.entries![0];
      expect(fetchedDeviceYWriteEntry.encodedData).toBe(base64url.baseEncode(deviceYData));

      const fetchedDeviceYWrite = await RecordsWrite.parse(fetchedDeviceYWriteEntry);
      expect(fetchedDeviceYWrite.author).toBe(alice.did);

      // Verify that Carol cannot write a chat message as Alice by invoking the Device X's grant
      const messageByCarolAsAlice = new TextEncoder().encode('Message from Carol pretending to be Alice');
      const writeByCarolAsAlice = await RecordsWrite.create({
        signer         : Jws.createSigner(carol),
        delegatedGrant : deviceXGrant.dataEncodedMessage,
        module,
        modulePath     : 'message', // this comes from `types` in module definition
        schema         : moduleDefinition.types.message.schema,
        dataFormat     : moduleDefinition.types.message.dataFormats[0],
        data           : messageByCarolAsAlice
      });

      const carolWriteReply =
        await dwn.processMessage(carol.did, writeByCarolAsAlice.message, { dataStream: DataStream.fromBytes(messageByCarolAsAlice) });
      expect(carolWriteReply.status.code).toBe(400);
      expect(carolWriteReply.status.detail).toContain(DwnErrorCode.RecordsAuthorDelegatedGrantGrantedToAndOwnerSignatureMismatch);
    });

    it('should independently enforce target module roles for author-delegated reads and queries', async () => {
      // scenario:
      // 1. Alice creates read and query delegated grants for device X,
      // 2. Bob starts a chat thread with Alice on his DWN
      // 3. device X should be able to read the chat thread
      // 4. Carol should not be able to read the chat thread using device X's delegated grant
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const deviceX = await TestDataGenerator.generateDidKeyPersona();
      const bob = await TestDataGenerator.generateDidKeyPersona();
      const carol = await TestDataGenerator.generateDidKeyPersona();

      // Bob has the chat module installed
      const moduleDefinition = threadRoleModuleDefinition;
      const module = threadRoleModuleDefinition.module;
      const modulesConfig = await TestDataGenerator.generateModulesConfigure({
        author: bob,
        moduleDefinition
      });
      const modulesConfigureReply = await dwn.processMessage(bob.did, modulesConfig.message);
      expect(modulesConfigureReply.status.code).toBe(202);

      // Bob starts a chat thread
      const threadRecord = await TestDataGenerator.generateRecordsWrite({
        author     : bob,
        module     : moduleDefinition.module,
        modulePath : 'thread',
      });
      const threadRoleReply = await dwn.processMessage(bob.did, threadRecord.message, { dataStream: threadRecord.dataStream });
      expect(threadRoleReply.status.code).toBe(202);

      // Bob adds Alice as a participant in the thread
      const participantRoleRecord = await TestDataGenerator.generateRecordsWrite({
        author          : bob,
        recipient       : alice.did,
        module          : moduleDefinition.module,
        modulePath      : 'thread/participant',
        parentContextId : threadRecord.message.contextId,
        data            : new TextEncoder().encode('Alice is my friend'),
      });
      const participantRoleReply = await dwn.processMessage(bob.did, participantRoleRecord.message, { dataStream: participantRoleRecord.dataStream });
      expect(participantRoleReply.status.code).toBe(202);

      // Bob writes a chat message in the thread
      const chatRecord = await TestDataGenerator.generateRecordsWrite({
        author          : bob,
        module          : moduleDefinition.module,
        modulePath      : 'thread/chat',
        parentContextId : threadRecord.message.contextId,
      });
      const chatRecordReply = await dwn.processMessage(bob.did, chatRecord.message, { dataStream: chatRecord.dataStream });
      expect(chatRecordReply.status.code).toBe(202);

      // Alice creates a delegated read grant for device X to perform read-like operations as Alice.
      const queryGrantForDeviceX = await PermissionsModule.createGrant({
        delegated   : true, // this is a delegated grant
        dateExpires : Time.createOffsetTimestamp({ seconds: 100 }),
        grantedTo   : deviceX.did,
        scope       : {
          interface : DwnInterfaceName.Records,
          method    : DwnMethodName.Read,
          module
        },
        signer: Jws.createSigner(alice)
      });

      // Alice creates a delegated read grant for device X to act as Alice.
      const readGrantForDeviceX = await PermissionsModule.createGrant({
        delegated   : true, // this is a delegated grant
        dateExpires : Time.createOffsetTimestamp({ seconds: 100 }),
        grantedTo   : deviceX.did,
        scope       : {
          interface : DwnInterfaceName.Records,
          method    : DwnMethodName.Read,
          module
        },
        signer: Jws.createSigner(alice)
      });

      // sanity verify Bob himself is able to query for the chat thread from Bob's DWN
      const recordsQueryByBob = await TestDataGenerator.generateRecordsQuery({
        author : bob,
        filter : { module }
      });
      const bobRecordsQueryReply = await dwn.processMessage(bob.did, recordsQueryByBob.message);
      expect(bobRecordsQueryReply.status.code).toBe(200);
      expect(bobRecordsQueryReply.entries).toHaveLength(3);

      // sanity verify Alice herself is able to query for the chat message from Bob's DWN
      const recordsQueryByAlice = await RecordsQuery.create({
        signer     : Jws.createSigner(alice),
        moduleRole : 'thread/participant',
        filter     : {
          module,
          contextId  : threadRecord.message.contextId,
          modulePath : 'thread/chat'
        }
      });
      const aliceRecordsQueryReply = await dwn.processMessage(bob.did, recordsQueryByAlice.message);
      expect(aliceRecordsQueryReply.status.code).toBe(200);
      expect(aliceRecordsQueryReply.entries).toHaveLength(1);

      // verify device X is able to query for the chat message from Bob's DWN
      const recordsQueryByDeviceX = await RecordsQuery.create({
        signer         : Jws.createSigner(deviceX),
        delegatedGrant : queryGrantForDeviceX.dataEncodedMessage,
        moduleRole     : 'thread/participant',
        filter         : {
          module,
          contextId  : threadRecord.message.contextId,
          modulePath : 'thread/chat'
        }
      });
      const deviceXRecordsQueryReply = await dwn.processMessage(bob.did, recordsQueryByDeviceX.message);
      expect(deviceXRecordsQueryReply.status.code).toBe(200);
      expect(deviceXRecordsQueryReply.entries).toHaveLength(1);

      // The author-to-device delegation does not grant Alice access to Bob's data.
      // Verify that Bob's module still independently authorizes Alice.
      const recordsReadByDeviceXWithoutRole = await RecordsRead.create({
        signer         : Jws.createSigner(deviceX),
        delegatedGrant : readGrantForDeviceX.dataEncodedMessage,
        filter         : {
          recordId: chatRecord.message.recordId
        }
      });
      const deviceXRecordsReadWithoutRoleReply = await dwn.processMessage(bob.did, recordsReadByDeviceXWithoutRole.message);
      expect(deviceXRecordsReadWithoutRoleReply.status.code).toBe(401);

      const recordsReadByDeviceXWithWrongRole = await RecordsRead.create({
        signer         : Jws.createSigner(deviceX),
        delegatedGrant : readGrantForDeviceX.dataEncodedMessage,
        moduleRole     : 'globalAdmin',
        filter         : {
          recordId: chatRecord.message.recordId
        }
      });
      const deviceXRecordsReadWithWrongRoleReply = await dwn.processMessage(bob.did, recordsReadByDeviceXWithWrongRole.message);
      expect(deviceXRecordsReadWithWrongRoleReply.status.code).toBe(401);
      expect(deviceXRecordsReadWithWrongRoleReply.status.detail).toContain(DwnErrorCode.ModuleAuthorizationMatchingRoleRecordNotFound);

      // Device X can read only when Alice invokes the role Bob assigned to her.
      const recordsReadByDeviceX = await RecordsRead.create({
        signer         : Jws.createSigner(deviceX),
        delegatedGrant : readGrantForDeviceX.dataEncodedMessage,
        moduleRole     : 'thread/participant',
        filter         : {
          recordId: chatRecord.message.recordId
        }
      });
      const deviceXRecordsReadReply = await dwn.processMessage(bob.did, recordsReadByDeviceX.message);
      expect(deviceXRecordsReadReply.status.code).toBe(200);
      expect(deviceXRecordsReadReply.entry!.recordsWrite?.recordId).toBe(chatRecord.message.recordId);

      // Verify that Carol cannot query as Alice by invoking the delegated grant granted to Device X
      const recordsQueryByCarol = await RecordsQuery.create({
        signer         : Jws.createSigner(carol),
        delegatedGrant : readGrantForDeviceX.dataEncodedMessage,
        moduleRole     : 'thread/participant',
        filter         : {
          module,
          contextId  : threadRecord.message.contextId,
          modulePath : 'thread/chat'
        }
      });
      const recordsQueryByCarolReply = await dwn.processMessage(bob.did, recordsQueryByCarol.message);
      expect(recordsQueryByCarolReply.status.code).toBe(400);
      expect(recordsQueryByCarolReply.status.detail).toContain(DwnErrorCode.RecordsAuthorDelegatedGrantGrantedToAndOwnerSignatureMismatch);

      // Verify that Carol cannot read as Alice by invoking the delegated grant granted to Device X
      const recordsReadByCarol = await RecordsRead.create({
        signer         : Jws.createSigner(carol),
        delegatedGrant : readGrantForDeviceX.dataEncodedMessage,
        moduleRole     : 'thread/participant',
        filter         : {
          recordId: chatRecord.message.recordId
        }
      });
      const recordsReadByCarolReply = await dwn.processMessage(bob.did, recordsReadByCarol.message);
      expect(recordsReadByCarolReply.status.code).toBe(400);
      expect(recordsQueryByCarolReply.status.detail).toContain(DwnErrorCode.RecordsAuthorDelegatedGrantGrantedToAndOwnerSignatureMismatch);
    });

    it('should scope author-delegated read-like grants to the matching context subtree', async () => {
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const deviceX = await TestDataGenerator.generateDidKeyPersona();
      const bob = await TestDataGenerator.generateDidKeyPersona();

      const moduleDefinition = threadRoleModuleDefinition;
      const module = threadRoleModuleDefinition.module;
      const modulesConfig = await TestDataGenerator.generateModulesConfigure({
        author: bob,
        moduleDefinition
      });
      const modulesConfigureReply = await dwn.processMessage(bob.did, modulesConfig.message);
      expect(modulesConfigureReply.status.code).toBe(202);

      const threadRecord = await TestDataGenerator.generateRecordsWrite({
        author     : bob,
        module     : moduleDefinition.module,
        modulePath : 'thread',
      });
      const threadRoleReply = await dwn.processMessage(bob.did, threadRecord.message, { dataStream: threadRecord.dataStream });
      expect(threadRoleReply.status.code).toBe(202);

      const participantRoleRecord = await TestDataGenerator.generateRecordsWrite({
        author          : bob,
        recipient       : alice.did,
        module          : moduleDefinition.module,
        modulePath      : 'thread/participant',
        parentContextId : threadRecord.message.contextId,
        data            : new TextEncoder().encode('Alice is my friend'),
      });
      const participantRoleReply = await dwn.processMessage(bob.did, participantRoleRecord.message, { dataStream: participantRoleRecord.dataStream });
      expect(participantRoleReply.status.code).toBe(202);

      const chatRecord = await TestDataGenerator.generateRecordsWrite({
        author          : bob,
        module          : moduleDefinition.module,
        modulePath      : 'thread/chat',
        parentContextId : threadRecord.message.contextId,
      });
      const chatRecordReply = await dwn.processMessage(bob.did, chatRecord.message, { dataStream: chatRecord.dataStream });
      expect(chatRecordReply.status.code).toBe(202);

      const contextScopedReadGrant = await PermissionsModule.createGrant({
        delegated   : true,
        dateExpires : Time.createOffsetTimestamp({ seconds: 100 }),
        grantedTo   : deviceX.did,
        scope       : {
          interface : DwnInterfaceName.Records,
          method    : DwnMethodName.Read,
          module,
          contextId : threadRecord.message.contextId,
        },
        signer: Jws.createSigner(alice)
      });

      const matchingQuery = await RecordsQuery.create({
        signer         : Jws.createSigner(deviceX),
        delegatedGrant : contextScopedReadGrant.dataEncodedMessage,
        moduleRole     : 'thread/participant',
        filter         : {
          module,
          contextId  : threadRecord.message.contextId,
          modulePath : 'thread/chat'
        }
      });
      const matchingQueryReply = await dwn.processMessage(bob.did, matchingQuery.message);
      expect(matchingQueryReply.status.code).toBe(200);
      expect(matchingQueryReply.entries?.map(entry => entry.recordId)).toEqual([chatRecord.message.recordId]);

      const mismatchingContextId = `${threadRecord.message.contextId}EVIL`;
      const mismatchingQuery = await RecordsQuery.create({
        signer         : Jws.createSigner(deviceX),
        delegatedGrant : contextScopedReadGrant.dataEncodedMessage,
        moduleRole     : 'thread/participant',
        filter         : {
          module,
          contextId  : mismatchingContextId,
          modulePath : 'thread/chat'
        }
      });
      const mismatchingQueryReply = await dwn.processMessage(bob.did, mismatchingQuery.message);
      expect(mismatchingQueryReply.status.code).toBe(401);
      expect(mismatchingQueryReply.status.detail).toContain(DwnErrorCode.RecordsGrantAuthorizationQueryOrSubscribeModuleScopeMismatch);

      const mismatchingSubscribe = await RecordsSubscribe.create({
        signer         : Jws.createSigner(deviceX),
        delegatedGrant : contextScopedReadGrant.dataEncodedMessage,
        moduleRole     : 'thread/participant',
        filter         : {
          module,
          contextId  : mismatchingContextId,
          modulePath : 'thread/chat'
        }
      });
      const mismatchingSubscribeReply = await dwn.processMessage(bob.did, mismatchingSubscribe.message);
      expect(mismatchingSubscribeReply.status.code).toBe(401);
      expect(mismatchingSubscribeReply.status.detail).toContain(DwnErrorCode.RecordsGrantAuthorizationQueryOrSubscribeModuleScopeMismatch);

      const subscriptionChatRecords:Set<string> = new Set();
      const captureChatRecords = async (msg: SubscriptionMessage): Promise<void> => {
        if (msg.type !== 'event') { return; }

        const recordId = (msg.event.message as RecordsWriteMessage).recordId;
        subscriptionChatRecords.add(recordId);
      };

      const matchingSubscribe = await RecordsSubscribe.create({
        signer         : Jws.createSigner(deviceX),
        delegatedGrant : contextScopedReadGrant.dataEncodedMessage,
        moduleRole     : 'thread/participant',
        filter         : {
          module,
          contextId  : threadRecord.message.contextId,
          modulePath : 'thread/chat'
        }
      });
      const matchingSubscribeReply = await dwn.processMessage(bob.did, matchingSubscribe.message, {
        subscriptionHandler: captureChatRecords
      });
      expect(matchingSubscribeReply.status.code).toBe(200);

      const subscribedChatRecord = await TestDataGenerator.generateRecordsWrite({
        author          : bob,
        module          : moduleDefinition.module,
        modulePath      : 'thread/chat',
        parentContextId : threadRecord.message.contextId,
      });
      const subscribedChatRecordReply = await dwn.processMessage(
        bob.did,
        subscribedChatRecord.message,
        { dataStream: subscribedChatRecord.dataStream }
      );
      expect(subscribedChatRecordReply.status.code).toBe(202);

      await Poller.pollUntilSuccessOrTimeout(async () => {
        expect(subscriptionChatRecords.has(subscribedChatRecord.message.recordId)).toBe(true);
      });

      await matchingSubscribeReply.subscription?.close();
    });

    it('should only allow correct entity invoking an author-delegated grant to subscribe', async () => {
      // scenario:
      // 1. Bob installs a chat module and creates a thread, adding Alice as a participant.
      // 2. Alice a creates subscribe delegated grant for device X,
      // 3. Carol should not be able to subscribe to the chat using deviceX's delegated grant.
      // 4. deviceX creates a subscription to receive events using the delegated grant.
      // 5. Bob writes two chat messages to the thread.
      // 6. The subscription should have received the chat messages.
      // 7. Bob deletes one of the chat messages.
      // 8. The subscription should have received the delete event.

      const alice = await TestDataGenerator.generateDidKeyPersona();
      const deviceX = await TestDataGenerator.generateDidKeyPersona();
      const bob = await TestDataGenerator.generateDidKeyPersona();
      const carol = await TestDataGenerator.generateDidKeyPersona();


      // Bob has the chat module installed
      const moduleDefinition = threadRoleModuleDefinition;
      const module = threadRoleModuleDefinition.module;
      const modulesConfig = await TestDataGenerator.generateModulesConfigure({
        author: bob,
        moduleDefinition
      });
      const modulesConfigureReply = await dwn.processMessage(bob.did, modulesConfig.message);
      expect(modulesConfigureReply.status.code).toBe(202);

      // Bob starts a chat thread
      const threadRecord = await TestDataGenerator.generateRecordsWrite({
        author     : bob,
        module     : moduleDefinition.module,
        modulePath : 'thread',
      });
      const threadRoleReply = await dwn.processMessage(bob.did, threadRecord.message, { dataStream: threadRecord.dataStream });
      expect(threadRoleReply.status.code).toBe(202);

      // Bob adds Alice as a participant in the thread
      const participantRoleRecord = await TestDataGenerator.generateRecordsWrite({
        author          : bob,
        recipient       : alice.did,
        module          : moduleDefinition.module,
        modulePath      : 'thread/participant',
        parentContextId : threadRecord.message.contextId,
        data            : new TextEncoder().encode('Alice is my friend'),
      });
      const participantRoleReply = await dwn.processMessage(bob.did, participantRoleRecord.message, { dataStream: participantRoleRecord.dataStream });
      expect(participantRoleReply.status.code).toBe(202);

      // Alice creates a delegated read grant for device X to subscribe as Alice.
      const subscribeGrantForDeviceX = await PermissionsModule.createGrant({
        delegated   : true, // this is a delegated grant
        dateExpires : Time.createOffsetTimestamp({ seconds: 100 }),
        grantedTo   : deviceX.did,
        scope       : {
          interface : DwnInterfaceName.Records,
          method    : DwnMethodName.Read,
          module
        },
        signer: Jws.createSigner(alice)
      });

      // Create a handler to set or delete the chat record ID in the subscription set depending on the interface method
      const subscriptionChatRecords:Set<string> = new Set();
      const captureChatRecords = async (msg: SubscriptionMessage): Promise<void> => {
        if (msg.type !== 'event') { return; }
        const { message } = msg.event;
        if ((message as any).descriptor.method === DwnMethodName.Delete) {
          const recordId = (message as any).descriptor.recordId;
          subscriptionChatRecords.delete(recordId);
        } else {
          const recordId = (message as RecordsWriteMessage).recordId;
          subscriptionChatRecords.add(recordId);
        }
      };

      // control: verify that device X cannot subscribe to the chat thread without the delegated grant
      const recordsSubscribeByDeviceXWithoutGrant = await RecordsSubscribe.create({
        signer     : Jws.createSigner(deviceX),
        moduleRole : 'thread/participant',
        filter     : {
          contextId  : threadRecord.message.contextId,
          module     : moduleDefinition.module,
          modulePath : 'thread/chat'
        }
      });
      const recordsSubscribeByDeviceXWithoutGrantReply = await dwn.processMessage(bob.did, recordsSubscribeByDeviceXWithoutGrant.message);
      expect(recordsSubscribeByDeviceXWithoutGrantReply.status.code).toBe(401, 'device X without grant subscribe');

      // control: verify that Carol cannot subscribe as Alice by invoking the delegated grant granted to Device X
      const recordsSubscribeByCarol = await RecordsSubscribe.create({
        signer         : Jws.createSigner(carol),
        delegatedGrant : subscribeGrantForDeviceX.dataEncodedMessage,
        moduleRole     : 'thread/participant',
        filter         : {
          contextId  : threadRecord.message.contextId,
          module     : moduleDefinition.module,
          modulePath : 'thread/chat'
        }
      });
      const recordsSubscribeByCarolReply = await dwn.processMessage(bob.did, recordsSubscribeByCarol.message);
      expect(recordsSubscribeByCarolReply.status.code).toBe(400, 'carol subscribe');
      expect(recordsSubscribeByCarolReply.status.detail).toContain(DwnErrorCode.RecordsAuthorDelegatedGrantGrantedToAndOwnerSignatureMismatch);

      // verify device X is able to subscribe the chat message from Bob's DWN using the delegated grant
      const recordsSubscribeByDeviceX = await RecordsSubscribe.create({
        signer         : Jws.createSigner(deviceX),
        delegatedGrant : subscribeGrantForDeviceX.dataEncodedMessage,
        moduleRole     : 'thread/participant',
        filter         : {
          contextId  : threadRecord.message.contextId,
          module     : moduleDefinition.module,
          modulePath : 'thread/chat'
        }
      });
      const recordsSubscribeByDeviceXReply = await dwn.processMessage(bob.did, recordsSubscribeByDeviceX.message, {
        subscriptionHandler: captureChatRecords
      });
      expect(recordsSubscribeByDeviceXReply.status.code).toBe(200, 'subscribe');

      // Bob writes chat messages in the thread
      const chatRecord1 = await TestDataGenerator.generateRecordsWrite({
        author          : bob,
        module          : moduleDefinition.module,
        modulePath      : 'thread/chat',
        parentContextId : threadRecord.message.contextId,
      });
      const chatRecord1Reply = await dwn.processMessage(bob.did, chatRecord1.message, { dataStream: chatRecord1.dataStream });
      expect(chatRecord1Reply.status.code).toBe(202);

      const chatRecord2 = await TestDataGenerator.generateRecordsWrite({
        author          : bob,
        module          : moduleDefinition.module,
        modulePath      : 'thread/chat',
        parentContextId : threadRecord.message.contextId,
      });
      const chatRecord2Reply = await dwn.processMessage(bob.did, chatRecord2.message, { dataStream: chatRecord2.dataStream });
      expect(chatRecord2Reply.status.code).toBe(202);

      await Poller.pollUntilSuccessOrTimeout(async () => {
        expect(subscriptionChatRecords.size).toBe(2);
        expect([ ...subscriptionChatRecords ]).toEqual(expect.arrayContaining([ chatRecord1.message.recordId, chatRecord2.message.recordId ]));
      });

      await recordsSubscribeByDeviceXReply.subscription?.close();
    });

    it('should only allow correct entity invoking an author-delegated grant to delete', async () => {
      // scenario:
      // 1. Bob installs the chat module on his DWN and makes Alice an admin
      // 2. Bob starts a chat thread with Carol on his DWN
      // 3. Alice creates a delegated grant for Device X to act as her
      // 4. Carol should not be able to delete a chat message as Alice using Device X's delegated grant
      // 5. Device X should be able to delete a chat message as Alice
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const deviceX = await TestDataGenerator.generateDidKeyPersona();
      const bob = await TestDataGenerator.generateDidKeyPersona();
      const carol = await TestDataGenerator.generateDidKeyPersona();

      // Bob has the chat module installed
      const moduleDefinition = threadRoleModuleDefinition;
      const module = threadRoleModuleDefinition.module;
      const modulesConfig = await TestDataGenerator.generateModulesConfigure({
        author: bob,
        moduleDefinition
      });
      const modulesConfigureReply = await dwn.processMessage(bob.did, modulesConfig.message);
      expect(modulesConfigureReply.status.code).toBe(202);

      // Bob adds Alice as an admin
      const globalAdminRecord = await TestDataGenerator.generateRecordsWrite({
        author     : bob,
        recipient  : alice.did,
        module     : moduleDefinition.module,
        modulePath : 'globalAdmin',
        data       : new TextEncoder().encode('I trust Alice to manage my chat thread'),
      });
      const globalAdminRecordReply = await dwn.processMessage(bob.did, globalAdminRecord.message, { dataStream: globalAdminRecord.dataStream });
      expect(globalAdminRecordReply.status.code).toBe(202);

      // Bob starts a chat thread
      const threadRecord = await TestDataGenerator.generateRecordsWrite({
        author     : bob,
        module     : moduleDefinition.module,
        modulePath : 'thread',
      });
      const threadRoleReply = await dwn.processMessage(bob.did, threadRecord.message, { dataStream: threadRecord.dataStream });
      expect(threadRoleReply.status.code).toBe(202);

      // Bob adds Carol as a participant in the thread
      const participantRoleRecord = await TestDataGenerator.generateRecordsWrite({
        author          : bob,
        recipient       : carol.did,
        module          : moduleDefinition.module,
        modulePath      : 'thread/participant',
        parentContextId : threadRecord.message.contextId
      });
      const participantRoleReply = await dwn.processMessage(bob.did, participantRoleRecord.message, { dataStream: participantRoleRecord.dataStream });
      expect(participantRoleReply.status.code).toBe(202);

      // Carol writes a chat message in the thread
      const chatRecord = await TestDataGenerator.generateRecordsWrite({
        author          : carol,
        moduleRole      : 'thread/participant',
        module          : moduleDefinition.module,
        modulePath      : 'thread/chat',
        parentContextId : threadRecord.message.contextId,
        data            : new TextEncoder().encode('A rude message'),
      });
      const chatRecordReply = await dwn.processMessage(bob.did, chatRecord.message, { dataStream: chatRecord.dataStream });
      expect(chatRecordReply.status.code).toBe(202);

      // Alice creates a delegated delete grant for device X to act as Alice.
      const deleteGrantForDeviceX = await PermissionsModule.createGrant({
        delegated   : true, // this is a delegated grant
        dateExpires : Time.createOffsetTimestamp({ seconds: 100 }),
        grantedTo   : deviceX.did,
        scope       : {
          interface : DwnInterfaceName.Records,
          method    : DwnMethodName.Delete,
          module
        },
        signer: Jws.createSigner(alice)
      });

      // verify Carol is not able to delete Carol's chat message from Bob's DWN
      const recordsDeleteByCarol = await RecordsDelete.create({
        signer         : Jws.createSigner(carol),
        delegatedGrant : deleteGrantForDeviceX.dataEncodedMessage,
        moduleRole     : 'thread/participant',
        recordId       : chatRecord.message.recordId
      });
      const carolRecordsDeleteReply = await dwn.processMessage(bob.did, recordsDeleteByCarol.message);
      expect(carolRecordsDeleteReply.status.code).toBe(400);

      // sanity verify the chat message is still in Bob's DWN
      const recordsQueryByBob = await TestDataGenerator.generateRecordsQuery({
        author : bob,
        filter : {
          modulePath : 'thread/chat',
          contextId  : threadRecord.message.contextId
        }
      });
      const bobRecordsQueryReply = await dwn.processMessage(bob.did, recordsQueryByBob.message);
      expect(bobRecordsQueryReply.status.code).toBe(200);
      expect(bobRecordsQueryReply.entries).toHaveLength(1);

      // verify device X is able to delete Carol's chat message from Bob's DWN
      const recordsDeleteByDeviceX = await RecordsDelete.create({
        signer         : Jws.createSigner(deviceX),
        delegatedGrant : deleteGrantForDeviceX.dataEncodedMessage,
        moduleRole     : 'globalAdmin',
        recordId       : chatRecord.message.recordId
      });
      const deviceXRecordsDeleteReply = await dwn.processMessage(bob.did, recordsDeleteByDeviceX.message);
      expect(deviceXRecordsDeleteReply.status.code).toBe(202);

      // sanity verify the chat message is no longer queryable from Bob's DWN
      const bobRecordsQueryReply2 = await dwn.processMessage(bob.did, recordsQueryByBob.message);
      expect(bobRecordsQueryReply2.status.code).toBe(200);
      expect(bobRecordsQueryReply2.entries).toHaveLength(0);
    });

    it('should not allow entity using a non-delegated grant as an author-delegated grant to invoke write', async () => {
      // scenario:
      // 1. Bob has the message module installed
      // 2. Alice creates a non-delegated grant for device X
      // 3. Verify that device X cannot write a `RecordsWrite` message to Bob's DWN as Alice using the non-delegated grant
      // 4. Sanity verify the message by device X did not get written to Bob's DWN
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const bob = await TestDataGenerator.generateDidKeyPersona();
      const deviceX = await TestDataGenerator.generateDidKeyPersona();

      // 1. Bob has the message module installed
      const moduleDefinition = messageModuleDefinition;
      const module = moduleDefinition.module;
      const modulesConfig = await TestDataGenerator.generateModulesConfigure({
        author: bob,
        moduleDefinition
      });
      const moduleConfigureReply = await dwn.processMessage(bob.did, modulesConfig.message);
      expect(moduleConfigureReply.status.code).toBe(202);

      // 2. Alice creates a non-delegated grant for device X
      const scope: PermissionScope = {
        interface : DwnInterfaceName.Records,
        method    : DwnMethodName.Write,
        module
      };

      const deviceXGrant = await PermissionsModule.createGrant({
        // delegated   : true, // intentionally commented out to show that this is not a delegated grant
        dateExpires : Time.createOffsetTimestamp({ seconds: 100 }),
        grantedTo   : deviceX.did,
        scope       : scope,
        signer      : Jws.createSigner(alice)
      });

      // 3. Verify that device X cannot write a `RecordsWrite` message to Bob's DWN as Alice using the non-delegated grant
      const deviceXData = new TextEncoder().encode('message from device X');
      const deviceXDataStream = DataStream.fromBytes(deviceXData);
      const messageByDeviceX = await RecordsWrite.create({
        signer         : Jws.createSigner(deviceX),
        delegatedGrant : deviceXGrant.dataEncodedMessage,
        module,
        modulePath     : 'message', // this comes from `types` in module definition
        schema         : moduleDefinition.types.message.schema,
        dataFormat     : moduleDefinition.types.message.dataFormats[0],
        data           : deviceXData
      });

      const deviceXWriteReply = await dwn.processMessage(bob.did, messageByDeviceX.message, { dataStream: deviceXDataStream });
      expect(deviceXWriteReply.status.code).toBe(400);
      expect(deviceXWriteReply.status.detail).toContain(DwnErrorCode.RecordsAuthorDelegatedGrantNotADelegatedGrant);

      // 4. Sanity verify the message by device X did not get written to Bob's DWN
      const recordsQueryByBob = await TestDataGenerator.generateRecordsQuery({
        author : bob,
        filter : { module }
      });
      const bobRecordsQueryReply = await dwn.processMessage(bob.did, recordsQueryByBob.message);
      expect(bobRecordsQueryReply.status.code).toBe(200);
      expect(bobRecordsQueryReply.entries).toHaveLength(0);
    });

    it('should not allow entity using a non-delegated grant as an author-delegated grant to invoke read', async () => {
      // scenario:
      // 1. Bob has the message module installed
      // 2. Alice writes a message to Bob's DWN
      // 3. Alice creates a non-delegated read grant for device X
      // 4. Verify that device X cannot read the message from Bob's DWN as Alice using the non-delegated grant
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const bob = await TestDataGenerator.generateDidKeyPersona();
      const deviceX = await TestDataGenerator.generateDidKeyPersona();

      // 1. Bob has the message module installed
      const moduleDefinition = messageModuleDefinition;
      const module = moduleDefinition.module;
      const modulesConfig = await TestDataGenerator.generateModulesConfigure({
        author: bob,
        moduleDefinition
      });
      const moduleConfigureReply = await dwn.processMessage(bob.did, modulesConfig.message);
      expect(moduleConfigureReply.status.code).toBe(202);

      // 2. Alice writes a message to Bob's DWN
      const messageByAlice = await TestDataGenerator.generateRecordsWrite({
        author     : alice,
        module,
        modulePath : 'message',
        schema     : moduleDefinition.types.message.schema,
        dataFormat : moduleDefinition.types.message.dataFormats[0],
      });
      const aliceWriteReply = await dwn.processMessage(bob.did, messageByAlice.message, { dataStream: messageByAlice.dataStream });
      expect(aliceWriteReply.status.code).toBe(202);

      // 3. Alice creates a non-delegated read grant for device X
      const deviceXGrant = await PermissionsModule.createGrant({
        // delegated   : true, // intentionally commented out to show that this is not a delegated grant
        dateExpires : Time.createOffsetTimestamp({ seconds: 100 }),
        grantedTo   : deviceX.did,
        scope       : {
          interface : DwnInterfaceName.Records,
          method    : DwnMethodName.Read,
          module
        },
        signer: Jws.createSigner(alice)
      });

      // 4. Verify that device X cannot read the message from Bob's DWN as Alice using the non-delegated grant
      const recordsReadByDeviceX = await RecordsRead.create({
        signer         : Jws.createSigner(deviceX),
        delegatedGrant : deviceXGrant.dataEncodedMessage,
        filter         : {
          recordId: messageByAlice.message.recordId
        }
      });

      const deviceXReadReply = await dwn.processMessage(bob.did, recordsReadByDeviceX.message);
      expect(deviceXReadReply.status.code).toBe(400);
      expect(deviceXReadReply.status.detail).toContain(DwnErrorCode.RecordsAuthorDelegatedGrantNotADelegatedGrant);
    });

    it('should not allow entity using a non-delegated grant as an author-delegated grant to invoke query', async () => {
      // scenario:
      // 1. Bob has the message module installed
      // 2. Alice creates a non-delegated read grant for device X
      // 3. Verify that device X cannot query Bob's DWN as Alice using the non-delegated grant
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const bob = await TestDataGenerator.generateDidKeyPersona();
      const deviceX = await TestDataGenerator.generateDidKeyPersona();

      // 1. Bob has the message module installed
      const moduleDefinition = messageModuleDefinition;
      const module = moduleDefinition.module;
      const modulesConfig = await TestDataGenerator.generateModulesConfigure({
        author: bob,
        moduleDefinition
      });
      const moduleConfigureReply = await dwn.processMessage(bob.did, modulesConfig.message);
      expect(moduleConfigureReply.status.code).toBe(202);

      // 2. Alice creates a non-delegated query grant for device X
      const deviceXGrant = await PermissionsModule.createGrant({
        // delegated   : true, // intentionally commented out to show that this is not a delegated grant
        dateExpires : Time.createOffsetTimestamp({ seconds: 100 }),
        grantedTo   : deviceX.did,
        scope       : {
          interface : DwnInterfaceName.Records,
          method    : DwnMethodName.Read,
          module
        },
        signer: Jws.createSigner(alice)
      });

      // 3. Verify that device X cannot query Bob's DWN as Alice using the non-delegated grant
      const recordsQueryByDeviceX = await RecordsQuery.create({
        signer         : Jws.createSigner(deviceX),
        delegatedGrant : deviceXGrant.dataEncodedMessage,
        filter         : {
          module,
          modulePath: 'message'
        }
      });

      const deviceXQueryReply = await dwn.processMessage(bob.did, recordsQueryByDeviceX.message);
      expect(deviceXQueryReply.status.code).toBe(400);
      expect(deviceXQueryReply.status.detail).toContain(DwnErrorCode.RecordsAuthorDelegatedGrantNotADelegatedGrant);
    });

    it('should not allow entity using a non-delegated grant as an author-delegated grant to invoke delete', async () => {
      // scenario:
      // 1. Bob has the message module installed
      // 2. Alice writes a message to Bob's DWN
      // 3. Alice creates a non-delegated delete grant for device X
      // 4. Verify that device X cannot delete the message from Bob's DWN as Alice using the non-delegated grant
      // 5. Sanity verify the message still exists in Bob's DWN
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const bob = await TestDataGenerator.generateDidKeyPersona();
      const deviceX = await TestDataGenerator.generateDidKeyPersona();

      // 1. Bob has the message module installed
      const moduleDefinition = messageModuleDefinition;
      const module = moduleDefinition.module;
      const modulesConfig = await TestDataGenerator.generateModulesConfigure({
        author: bob,
        moduleDefinition
      });
      const moduleConfigureReply = await dwn.processMessage(bob.did, modulesConfig.message);
      expect(moduleConfigureReply.status.code).toBe(202);

      // 2. Alice writes a message to Bob's DWN
      const messageByAlice = await TestDataGenerator.generateRecordsWrite({
        author     : alice,
        module,
        modulePath : 'message',
        schema     : moduleDefinition.types.message.schema,
        dataFormat : moduleDefinition.types.message.dataFormats[0],
      });
      const aliceWriteReply = await dwn.processMessage(bob.did, messageByAlice.message, { dataStream: messageByAlice.dataStream });
      expect(aliceWriteReply.status.code).toBe(202);

      // 3. Alice creates a non-delegated delete grant for device X
      const deviceXGrant = await PermissionsModule.createGrant({
        // delegated   : true, // intentionally commented out to show that this is not a delegated grant
        dateExpires : Time.createOffsetTimestamp({ seconds: 100 }),
        grantedTo   : deviceX.did,
        scope       : {
          interface : DwnInterfaceName.Records,
          method    : DwnMethodName.Delete,
          module
        },
        signer: Jws.createSigner(alice)
      });

      // 4. Verify that device X cannot delete the message from Bob's DWN as Alice using the non-delegated grant
      const recordsDeleteByDeviceX = await RecordsDelete.create({
        signer         : Jws.createSigner(deviceX),
        delegatedGrant : deviceXGrant.dataEncodedMessage,
        recordId       : messageByAlice.message.recordId
      });

      const deviceXDeleteReply = await dwn.processMessage(bob.did, recordsDeleteByDeviceX.message);
      expect(deviceXDeleteReply.status.code).toBe(400);
      expect(deviceXDeleteReply.status.detail).toContain(DwnErrorCode.RecordsAuthorDelegatedGrantNotADelegatedGrant);

      // 5. Sanity verify the message still exists in Bob's DWN
      const recordsQueryByBob = await TestDataGenerator.generateRecordsQuery({
        author : bob,
        filter : { module }
      });
      const bobRecordsQueryReply = await dwn.processMessage(bob.did, recordsQueryByBob.message);
      expect(bobRecordsQueryReply.status.code).toBe(200);
      expect(bobRecordsQueryReply.entries).toHaveLength(1);
    });

    it('should fail if author-delegated grant has a mismatching module scope - write', async () => {
      // scenario:
      // 1. Alice creates a delegated grant for device X to act as her for a module that is NOT email module
      // 2. Bob has email module configured for his DWN that allows anyone to write an email to him
      // 3. Device X attempts to use the delegated grant to write an email to Bob as Alice
      // 4. Bob's DWN should reject Device X's message
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const deviceX = await TestDataGenerator.generateDidKeyPersona();
      const bob = await TestDataGenerator.generateDidKeyPersona();

      // 1. Alice creates a delegated grant for device X to act as her for a module that is NOT email module
      const scope: PermissionScope = {
        interface : DwnInterfaceName.Records,
        method    : DwnMethodName.Write,
        module    : 'random-module'
      };

      const deviceXGrant = await PermissionsModule.createGrant({
        delegated   : true, // this is a delegated grant
        dateExpires : Time.createOffsetTimestamp({ seconds: 100 }),
        grantedTo   : deviceX.did,
        scope       : scope,
        signer      : Jws.createSigner(alice)
      });

      // 2. Bob has email module configured for his DWN that allows anyone to write an email to him
      const moduleDefinition = emailModuleDefinition;
      const module = moduleDefinition.module;
      const modulesConfig = await TestDataGenerator.generateModulesConfigure({
        author: bob,
        moduleDefinition
      });
      const moduleConfigureReply = await dwn.processMessage(bob.did, modulesConfig.message);
      expect(moduleConfigureReply.status.code).toBe(202);

      // 3. Device X attempts to use the delegated grant to write an email to Bob as Alice
      const deviceXData = new TextEncoder().encode('message from device X');
      const deviceXDataStream = DataStream.fromBytes(deviceXData);
      const messageByDeviceX = await RecordsWrite.create({
        signer         : Jws.createSigner(deviceX),
        delegatedGrant : deviceXGrant.dataEncodedMessage,
        module,
        modulePath     : 'email', // this comes from `types` in module definition
        schema         : moduleDefinition.types.email.schema,
        dataFormat     : moduleDefinition.types.email.dataFormats[0],
        data           : deviceXData
      });

      const deviceXWriteReply = await dwn.processMessage(bob.did, messageByDeviceX.message, { dataStream: deviceXDataStream });
      expect(deviceXWriteReply.status.code).toBe(401);
      expect(deviceXWriteReply.status.detail).toContain(DwnErrorCode.RecordsGrantAuthorizationScopeModuleMismatch);
    });

    it('should fail if author-delegated grant has a mismatching module scope - query, subscribe & read', async () => {
      // scenario:
      // 1. Bob starts a chat thread with Alice on his DWN
      // 2. Alice creates a delegated grant for device X to act as her for a module that is NOT chat module
      // 3. Device X attempts to use the delegated grant to read, query and subscribe to the chat thread and gets rejected by Bob's DWN

      const alice = await TestDataGenerator.generateDidKeyPersona();
      const deviceX = await TestDataGenerator.generateDidKeyPersona();
      const bob = await TestDataGenerator.generateDidKeyPersona();

      // 1. Bob starts a chat thread with Alice on his DWN

      // Bob has the chat module installed
      const moduleDefinition = threadRoleModuleDefinition;
      const module = threadRoleModuleDefinition.module;
      const modulesConfig = await TestDataGenerator.generateModulesConfigure({
        author: bob,
        moduleDefinition
      });
      const modulesConfigureReply = await dwn.processMessage(bob.did, modulesConfig.message);
      expect(modulesConfigureReply.status.code).toBe(202);

      // Bob starts a chat thread
      const threadRecord = await TestDataGenerator.generateRecordsWrite({
        author     : bob,
        module     : moduleDefinition.module,
        modulePath : 'thread',
      });
      const threadRoleReply = await dwn.processMessage(bob.did, threadRecord.message, { dataStream: threadRecord.dataStream });
      expect(threadRoleReply.status.code).toBe(202);

      // Bob adds Alice as a participant in the thread
      const participantRoleRecord = await TestDataGenerator.generateRecordsWrite({
        author          : bob,
        recipient       : alice.did,
        module          : moduleDefinition.module,
        modulePath      : 'thread/participant',
        parentContextId : threadRecord.message.contextId,
        data            : new TextEncoder().encode('Alice is my friend'),
      });
      const participantRoleReply = await dwn.processMessage(bob.did, participantRoleRecord.message, { dataStream: participantRoleRecord.dataStream });
      expect(participantRoleReply.status.code).toBe(202);

      // Bob writes a chat message in the thread
      const chatRecord = await TestDataGenerator.generateRecordsWrite({
        author          : bob,
        module          : moduleDefinition.module,
        modulePath      : 'thread/chat',
        parentContextId : threadRecord.message.contextId,
      });
      const chatRecordReply = await dwn.processMessage(bob.did, chatRecord.message, { dataStream: chatRecord.dataStream });
      expect(chatRecordReply.status.code).toBe(202);


      // 2. Alice creates a delegated grant for device X to act as her for a module that is NOT chat module

      // Alice creates a delegated read grant for device X to query as Alice but not for chat module
      const queryGrantForDeviceX = await PermissionsModule.createGrant({
        delegated   : true, // this is a delegated grant
        dateExpires : Time.createOffsetTimestamp({ seconds: 100 }),
        grantedTo   : deviceX.did,
        scope       : {
          interface : DwnInterfaceName.Records,
          method    : DwnMethodName.Read,
          module    : 'some-other-module'
        },
        signer: Jws.createSigner(alice)
      });

      // Alice creates a delegated read grant for device X to act as Alice but not for chat module
      const readGrantForDeviceX = await PermissionsModule.createGrant({
        delegated   : true, // this is a delegated grant
        dateExpires : Time.createOffsetTimestamp({ seconds: 100 }),
        grantedTo   : deviceX.did,
        scope       : {
          interface : DwnInterfaceName.Records,
          method    : DwnMethodName.Read,
          module    : 'some-other-module'
        },
        signer: Jws.createSigner(alice)
      });

      // Alice creates a delegated read grant for device X to subscribe as Alice but not for chat module
      const subscribeGrantForDeviceX = await PermissionsModule.createGrant({
        delegated   : true, // this is a delegated grant
        dateExpires : Time.createOffsetTimestamp({ seconds: 100 }),
        grantedTo   : deviceX.did,
        scope       : {
          interface : DwnInterfaceName.Records,
          method    : DwnMethodName.Read,
          module    : 'some-other-module'
        },
        signer: Jws.createSigner(alice)
      });


      // 3. Device X attempts to use the delegated grant to read, query and subscribe to the chat thread and gets rejected by Bob's DWN

      // verify device X querying for the chat message from Bob's DWN fails
      const recordsQueryByDeviceX = await RecordsQuery.create({
        signer         : Jws.createSigner(deviceX),
        delegatedGrant : queryGrantForDeviceX.dataEncodedMessage,
        moduleRole     : 'thread/participant',
        filter         : {
          module,
          contextId  : threadRecord.message.contextId,
          modulePath : 'thread/chat'
        }
      });
      const deviceXRecordsQueryReply = await dwn.processMessage(bob.did, recordsQueryByDeviceX.message);
      expect(deviceXRecordsQueryReply.status.code).toBe(401);
      expect(deviceXRecordsQueryReply.status.detail).toContain(DwnErrorCode.RecordsGrantAuthorizationQueryOrSubscribeModuleScopeMismatch);

      // verify device X reading for the chat message from Bob's DWN fails
      const recordsReadByDeviceX = await RecordsRead.create({
        signer         : Jws.createSigner(deviceX),
        delegatedGrant : readGrantForDeviceX.dataEncodedMessage,
        moduleRole     : 'thread/participant',
        filter         : {
          recordId: chatRecord.message.recordId
        }
      });
      const deviceXReadReply = await dwn.processMessage(bob.did, recordsReadByDeviceX.message);
      expect(deviceXReadReply.status.code).toBe(401);
      expect(deviceXReadReply.status.detail).toContain(DwnErrorCode.RecordsGrantAuthorizationScopeModuleMismatch);

      // verify device X subscribing to the chat message from Bob's DWN fails
      const recordsSubscribeByDeviceX = await RecordsSubscribe.create({
        signer         : Jws.createSigner(deviceX),
        delegatedGrant : subscribeGrantForDeviceX.dataEncodedMessage,
        moduleRole     : 'thread/participant',
        filter         : {
          module,
          contextId  : threadRecord.message.contextId,
          modulePath : 'thread/chat'
        }
      });
      const deviceXRecordsSubscribeReply = await dwn.processMessage(bob.did, recordsSubscribeByDeviceX.message);
      expect(deviceXRecordsSubscribeReply.status.code).toBe(401);
      expect(deviceXRecordsSubscribeReply.status.detail).toContain(DwnErrorCode.RecordsGrantAuthorizationQueryOrSubscribeModuleScopeMismatch);
    });

    it('should fail if author-delegated grant has a mismatching module scope - delete', async () => {
      // scenario:
      // 1. Bob installs the chat module on his DWN and makes Alice an admin
      // 2. Bob starts a chat thread with Carol on his DWN
      // 3. Alice creates a delegated delete grant for Device X to act as her for a module that is NOT chat module
      // 4. Device X should NOT be able to delete a chat message as Alice
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const deviceX = await TestDataGenerator.generateDidKeyPersona();
      const bob = await TestDataGenerator.generateDidKeyPersona();
      const carol = await TestDataGenerator.generateDidKeyPersona();

      // Bob has the chat module installed
      const moduleDefinition = threadRoleModuleDefinition;
      const modulesConfig = await TestDataGenerator.generateModulesConfigure({
        author: bob,
        moduleDefinition
      });
      const modulesConfigureReply = await dwn.processMessage(bob.did, modulesConfig.message);
      expect(modulesConfigureReply.status.code).toBe(202);

      // Bob adds Alice as an admin
      const globalAdminRecord = await TestDataGenerator.generateRecordsWrite({
        author     : bob,
        recipient  : alice.did,
        module     : moduleDefinition.module,
        modulePath : 'globalAdmin',
        data       : new TextEncoder().encode('I trust Alice to manage my chat thread'),
      });
      const globalAdminRecordReply = await dwn.processMessage(bob.did, globalAdminRecord.message, { dataStream: globalAdminRecord.dataStream });
      expect(globalAdminRecordReply.status.code).toBe(202);

      // Bob starts a chat thread
      const threadRecord = await TestDataGenerator.generateRecordsWrite({
        author     : bob,
        module     : moduleDefinition.module,
        modulePath : 'thread',
      });
      const threadRoleReply = await dwn.processMessage(bob.did, threadRecord.message, { dataStream: threadRecord.dataStream });
      expect(threadRoleReply.status.code).toBe(202);

      // Bob adds Carol as a participant in the thread
      const participantRoleRecord = await TestDataGenerator.generateRecordsWrite({
        author          : bob,
        recipient       : carol.did,
        module          : moduleDefinition.module,
        modulePath      : 'thread/participant',
        parentContextId : threadRecord.message.contextId
      });
      const participantRoleReply = await dwn.processMessage(bob.did, participantRoleRecord.message, { dataStream: participantRoleRecord.dataStream });
      expect(participantRoleReply.status.code).toBe(202);

      // Carol writes a chat message in the thread
      const chatRecord = await TestDataGenerator.generateRecordsWrite({
        author          : carol,
        moduleRole      : 'thread/participant',
        module          : moduleDefinition.module,
        modulePath      : 'thread/chat',
        parentContextId : threadRecord.message.contextId,
        data            : new TextEncoder().encode('A rude message'),
      });
      const chatRecordReply = await dwn.processMessage(bob.did, chatRecord.message, { dataStream: chatRecord.dataStream });
      expect(chatRecordReply.status.code).toBe(202);

      // Alice creates a delegated delete grant for Device X to act as her for a module that is NOT chat module
      const delegatedGrantForDeviceX = await PermissionsModule.createGrant({
        delegated   : true, // this is a delegated grant
        dateExpires : Time.createOffsetTimestamp({ seconds: 100 }),
        grantedTo   : deviceX.did,
        scope       : {
          interface : DwnInterfaceName.Records,
          method    : DwnMethodName.Delete,
          module    : 'some-module-that-is-not-chat'
        },
        signer: Jws.createSigner(alice)
      });

      // verify device X is NOT able to delete Carol's chat message from Bob's DWN
      const recordsDeleteByDeviceX = await RecordsDelete.create({
        signer         : Jws.createSigner(deviceX),
        delegatedGrant : delegatedGrantForDeviceX.dataEncodedMessage,
        moduleRole     : 'globalAdmin',
        recordId       : chatRecord.message.recordId
      });
      const deviceXRecordsDeleteReply = await dwn.processMessage(bob.did, recordsDeleteByDeviceX.message);
      expect(deviceXRecordsDeleteReply.status.code).toBe(401);
      expect(deviceXRecordsDeleteReply.status.detail).toContain(DwnErrorCode.RecordsGrantAuthorizationDeleteModuleScopeMismatch);

      // sanity verify the chat message is still in Bob's DWN
      const recordsQueryByBob = await TestDataGenerator.generateRecordsQuery({
        author : bob,
        filter : {
          modulePath : 'thread/chat',
          contextId  : threadRecord.message.contextId
        }
      });
      const bobRecordsQueryReply = await dwn.processMessage(bob.did, recordsQueryByBob.message);
      expect(bobRecordsQueryReply.status.code).toBe(200);
      expect(bobRecordsQueryReply.entries).toHaveLength(1);
    });

    it('should fail if presented with an author-delegated grant with invalid grantor signature - write', async () => {
      // scenario:
      // 1. Bob has the message module installed
      // 2. Alice creates a delegated grant for device X to write as Alice, but with invalid signature
      // 3. Verify that device X cannot write a `RecordsWrite` message to Bob's DWN as Alice using the delegated grant with invalid grantor signature
      // 4. Sanity verify the message by device X did not get written to Bob's DWN
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const bob = await TestDataGenerator.generateDidKeyPersona();
      const deviceX = await TestDataGenerator.generateDidKeyPersona();

      // 1. Bob has the message module installed
      const moduleDefinition = messageModuleDefinition;
      const module = moduleDefinition.module;
      const modulesConfig = await TestDataGenerator.generateModulesConfigure({
        author: bob,
        moduleDefinition
      });
      const moduleConfigureReply = await dwn.processMessage(bob.did, modulesConfig.message);
      expect(moduleConfigureReply.status.code).toBe(202);

      // 2. Alice creates a delegated grant for device X to write as Alice, but with invalid signature
      const scope: PermissionScope = {
        interface : DwnInterfaceName.Records,
        method    : DwnMethodName.Write,
        module
      };

      const deviceXGrant = await PermissionsModule.createGrant({
        delegated   : true,
        dateExpires : Time.createOffsetTimestamp({ seconds: 100 }),
        grantedTo   : deviceX.did,
        scope       : scope,
        signer      : Jws.createSigner(alice)
      });

      const deviceXGrantMessage = deviceXGrant.dataEncodedMessage;
      deviceXGrantMessage.authorization.signature.signatures[0].signature = await TestDataGenerator.randomSignatureString();

      // 3. Verify that device X cannot write a `RecordsWrite` message to Bob's DWN as Alice using the delegated grant with invalid grantor signature
      const deviceXData = new TextEncoder().encode('message from device X');
      const deviceXDataStream = DataStream.fromBytes(deviceXData);
      const messageByDeviceX = await RecordsWrite.create({
        signer         : Jws.createSigner(deviceX),
        delegatedGrant : deviceXGrantMessage,
        module,
        modulePath     : 'message', // this comes from `types` in module definition
        schema         : moduleDefinition.types.message.schema,
        dataFormat     : moduleDefinition.types.message.dataFormats[0],
        data           : deviceXData
      });

      const deviceXWriteReply = await dwn.processMessage(bob.did, messageByDeviceX.message, { dataStream: deviceXDataStream });
      expect(deviceXWriteReply.status.code).toBe(401);
      expect(deviceXWriteReply.status.detail).toContain(DwnErrorCode.GeneralJwsVerifierInvalidSignature);

      // 4. Sanity verify the message by device X did not get written to Bob's DWN
      const recordsQueryByBob = await TestDataGenerator.generateRecordsQuery({
        author : bob,
        filter : { module }
      });
      const bobRecordsQueryReply = await dwn.processMessage(bob.did, recordsQueryByBob.message);
      expect(bobRecordsQueryReply.status.code).toBe(200);
      expect(bobRecordsQueryReply.entries).toHaveLength(0);
    });

    it('should fail if the CID of the author-delegated grant and the grant ID in the payload of the message signature is mismatching - write', async () => {
      // scenario:
      // 1. Bob has the message module installed
      // 2. Alice creates two delegated grants for device X to write as Alice
      // 3. Verify that device X cannot write a `RecordsWrite` message to Bob's DWN as Alice using a mismatching delegated grant ID
      // 4. Sanity verify the message by device X did not get written to Bob's DWN
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const bob = await TestDataGenerator.generateDidKeyPersona();
      const deviceX = await TestDataGenerator.generateDidKeyPersona();

      // 1. Bob has the message module installed
      const moduleDefinition = messageModuleDefinition;
      const module = moduleDefinition.module;
      const modulesConfig = await TestDataGenerator.generateModulesConfigure({
        author: bob,
        moduleDefinition
      });
      const moduleConfigureReply = await dwn.processMessage(bob.did, modulesConfig.message);
      expect(moduleConfigureReply.status.code).toBe(202);

      // 2. Alice creates two delegated grants for device X to write as Alice
      const scope: PermissionScope = {
        interface : DwnInterfaceName.Records,
        method    : DwnMethodName.Write,
        module
      };

      const deviceXGrant = await PermissionsModule.createGrant({
        delegated   : true,
        dateExpires : Time.createOffsetTimestamp({ seconds: 100 }),
        grantedTo   : deviceX.did,
        scope       : scope,
        signer      : Jws.createSigner(alice)
      });

      await Time.minimalSleep();

      const deviceXGrant2 = await PermissionsModule.createGrant({
        delegated   : true,
        dateExpires : Time.createOffsetTimestamp({ seconds: 100 }),
        grantedTo   : deviceX.did,
        scope       : scope,
        signer      : Jws.createSigner(alice)
      });

      // 3. Verify that device X cannot write a `RecordsWrite` message to Bob's DWN as Alice using a mismatching delegated grant ID
      const deviceXData = new TextEncoder().encode('message from device X');
      const deviceXDataStream = DataStream.fromBytes(deviceXData);
      const messageByDeviceX = await RecordsWrite.create({
        signer         : Jws.createSigner(deviceX),
        delegatedGrant : deviceXGrant.dataEncodedMessage,
        module,
        modulePath     : 'message', // this comes from `types` in module definition
        schema         : moduleDefinition.types.message.schema,
        dataFormat     : moduleDefinition.types.message.dataFormats[0],
        data           : deviceXData
      });

      messageByDeviceX.message.authorization.authorDelegatedGrant = deviceXGrant2.dataEncodedMessage; // intentionally have a mismatching grant

      const deviceXWriteReply = await dwn.processMessage(bob.did, messageByDeviceX.message, { dataStream: deviceXDataStream });
      expect(deviceXWriteReply.status.code).toBe(400);
      expect(deviceXWriteReply.status.detail).toContain(DwnErrorCode.RecordsAuthorDelegatedGrantCidMismatch);

      // 4. Sanity verify the message by device X did not get written to Bob's DWN
      const recordsQueryByBob = await TestDataGenerator.generateRecordsQuery({
        author : bob,
        filter : { module }
      });
      const bobRecordsQueryReply = await dwn.processMessage(bob.did, recordsQueryByBob.message);
      expect(bobRecordsQueryReply.status.code).toBe(200);
      expect(bobRecordsQueryReply.entries).toHaveLength(0);
    });

    it('should fail if author-delegated grant is revoked - write', async () => {
      // scenario:
      // 1. Bob has the message module installed
      // 2. Alice creates a delegated grant for device X to write as Alice
      // 3. Alice revokes the grant
      // 4. Verify that device X cannot write a `RecordsWrite` message to Bob's DWN as Alice using a revoked delegated grant
      // 5. Sanity verify the message by device X did not get written to Bob's DWN
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const bob = await TestDataGenerator.generateDidKeyPersona();
      const deviceX = await TestDataGenerator.generateDidKeyPersona();

      // 1. Bob has the message module installed
      const moduleDefinition = messageModuleDefinition;
      const module = moduleDefinition.module;
      const modulesConfig = await TestDataGenerator.generateModulesConfigure({
        author: bob,
        moduleDefinition
      });
      const moduleConfigureReply = await dwn.processMessage(bob.did, modulesConfig.message);
      expect(moduleConfigureReply.status.code).toBe(202);

      // 2. Alice creates a delegated grant for device X to write as Alice
      const scope: PermissionScope = {
        interface : DwnInterfaceName.Records,
        method    : DwnMethodName.Write,
        module
      };

      const deviceXGrant = await PermissionsModule.createGrant({
        delegated   : true,
        dateExpires : Time.createOffsetTimestamp({ seconds: 100 }),
        grantedTo   : deviceX.did,
        scope       : scope,
        signer      : Jws.createSigner(alice)
      });
      const deviceXGrantDataStream = DataStream.fromBytes(deviceXGrant.permissionGrantBytes);
      const permissionGrantWriteReply = await dwn.processMessage(
        alice.did,
        deviceXGrant.recordsWrite.message,
        { dataStream: deviceXGrantDataStream }
      );
      expect(permissionGrantWriteReply.status.code).toBe(202);

      // 3. Alice revokes the grant
      const permissionRevoke = await PermissionsModule.createRevocation({
        signer : Jws.createSigner(alice),
        grant  : PermissionGrant.parse(deviceXGrant.dataEncodedMessage),
      });
      const revocationDataStream = DataStream.fromBytes(permissionRevoke.permissionRevocationBytes);
      const permissionRevokeReply = await dwn.processMessage(alice.did, permissionRevoke.recordsWrite.message, { dataStream: revocationDataStream });
      expect(permissionRevokeReply.status.code).toBe(202);

      // 3. Verify that device X cannot write a `RecordsWrite` message to Bob's DWN as Alice using a mismatching delegated grant ID
      const deviceXData = new TextEncoder().encode('message from device X');
      const deviceXDataStream = DataStream.fromBytes(deviceXData);
      const messageByDeviceX = await RecordsWrite.create({
        signer         : Jws.createSigner(deviceX),
        delegatedGrant : deviceXGrant.dataEncodedMessage,
        module,
        modulePath     : 'message', // this comes from `types` in module definition
        schema         : moduleDefinition.types.message.schema,
        dataFormat     : moduleDefinition.types.message.dataFormats[0],
        data           : deviceXData
      });

      const deviceXWriteReply = await dwn.processMessage(bob.did, messageByDeviceX.message, { dataStream: deviceXDataStream });
      expect(deviceXWriteReply.status.code).toBe(401);
      expect(deviceXWriteReply.status.detail).toContain(DwnErrorCode.GrantAuthorizationGrantRevoked);

      // 4. Sanity verify the message by device X did not get written to Bob's DWN
      const recordsQueryByBob = await TestDataGenerator.generateRecordsQuery({
        author : bob,
        filter : { module }
      });
      const bobRecordsQueryReply = await dwn.processMessage(bob.did, recordsQueryByBob.message);
      expect(bobRecordsQueryReply.status.code).toBe(200);
      expect(bobRecordsQueryReply.entries).toHaveLength(0);
    });

    it('should fail if author-delegated grant is expired - write', async () => {
      // scenario:
      // 1. Bob has the message module installed
      // 2. Alice creates a delegated grant for device X to write as Alice, but make it expired
      // 3. Verify that device X cannot write a `RecordsWrite` message to Bob's DWN as Alice using an expired delegated grant
      // 4. Sanity verify the message by device X did not get written to Bob's DWN
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const bob = await TestDataGenerator.generateDidKeyPersona();
      const deviceX = await TestDataGenerator.generateDidKeyPersona();

      // 1. Bob has the message module installed
      const moduleDefinition = messageModuleDefinition;
      const module = moduleDefinition.module;
      const modulesConfig = await TestDataGenerator.generateModulesConfigure({
        author: bob,
        moduleDefinition
      });
      const moduleConfigureReply = await dwn.processMessage(bob.did, modulesConfig.message);
      expect(moduleConfigureReply.status.code).toBe(202);

      // 2. Alice creates a delegated grant for device X to write as Alice, but make it expired
      const scope: PermissionScope = {
        interface : DwnInterfaceName.Records,
        method    : DwnMethodName.Write,
        module
      };

      const deviceXGrant = await PermissionsModule.createGrant({
        delegated   : true,
        dateExpires : Time.getCurrentTimestamp(), // intentionally set to current time to make it expired immediately
        grantedTo   : deviceX.did,
        scope       : scope,
        signer      : Jws.createSigner(alice)
      });

      // 3. Verify that device X cannot write a `RecordsWrite` message to Bob's DWN as Alice using an expired delegated grant
      const deviceXData = new TextEncoder().encode('message from device X');
      const deviceXDataStream = DataStream.fromBytes(deviceXData);
      const messageByDeviceX = await RecordsWrite.create({
        signer         : Jws.createSigner(deviceX),
        delegatedGrant : deviceXGrant.dataEncodedMessage,
        module,
        modulePath     : 'message', // this comes from `types` in module definition
        schema         : moduleDefinition.types.message.schema,
        dataFormat     : moduleDefinition.types.message.dataFormats[0],
        data           : deviceXData
      });

      const deviceXWriteReply = await dwn.processMessage(bob.did, messageByDeviceX.message, { dataStream: deviceXDataStream });
      expect(deviceXWriteReply.status.code).toBe(401);
      expect(deviceXWriteReply.status.detail).toContain(DwnErrorCode.GrantAuthorizationGrantExpired);

      // 4. Sanity verify the message by device X did not get written to Bob's DWN
      const recordsQueryByBob = await TestDataGenerator.generateRecordsQuery({
        author : bob,
        filter : { module }
      });
      const bobRecordsQueryReply = await dwn.processMessage(bob.did, recordsQueryByBob.message);
      expect(bobRecordsQueryReply.status.code).toBe(200);
      expect(bobRecordsQueryReply.entries).toHaveLength(0);
    });

    describe('embedded delegated grant integrity binding', () => {
      it('should accept a portable formatted multibyte JSON grant with trailing newline on RecordsWrite', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        const deviceX = await TestDataGenerator.generateDidKeyPersona();

        const moduleDefinition = messageModuleDefinition;
        const module = moduleDefinition.module;
        const modulesConfig = await TestDataGenerator.generateModulesConfigure({
          author: alice,
          moduleDefinition,
        });
        expect((await dwn.processMessage(alice.did, modulesConfig.message)).status.code).toBe(202);

        const formattedJson = `${JSON.stringify({
          dateExpires : Time.createOffsetTimestamp({ seconds: 100 }),
          delegated   : true,
          description : 'portable grant — héllo 🌍',
          scope       : {
            interface : DwnInterfaceName.Records,
            method    : DwnMethodName.Write,
            module,
          },
        }, null, 2)}\n`;
        const formattedBytes = Encoder.stringToBytes(formattedJson);

        const grantWrite = await RecordsWrite.create({
          signer     : Jws.createSigner(alice),
          recipient  : deviceX.did,
          module     : PermissionsModule.uri,
          modulePath : PermissionsModule.grantPath,
          dataFormat : 'application/json',
          data       : formattedBytes,
          tags       : { module },
        });
        const portableGrant = {
          ...grantWrite.message,
          encodedData: Encoder.bytesToBase64Url(formattedBytes),
        };

        // Grant is intentionally NOT written to Alice's DWN (portable grant).
        const data = Encoder.stringToBytes('from device X');
        const recordsWrite = await RecordsWrite.create({
          signer         : Jws.createSigner(deviceX),
          delegatedGrant : portableGrant,
          module,
          modulePath     : 'message',
          schema         : moduleDefinition.types.message.schema,
          dataFormat     : moduleDefinition.types.message.dataFormats[0],
          data,
        });

        const reply = await dwn.processMessage(alice.did, recordsWrite.message, { dataStream: DataStream.fromBytes(data) });
        expect(reply.status.code).toBe(202);
      });

      it('should reject same-length tampered encodedData in embedded grants for RecordsWrite, RecordsRead, and RecordsQuery', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        const deviceX = await TestDataGenerator.generateDidKeyPersona();

        const moduleA = 'https://example.com/module/app-a';
        const moduleB = 'https://example.com/module/app-b';
        const moduleBDef = {
          module    : moduleB,
          published : false,
          types     : { note: { dataFormats: ['text/plain'] } },
          structure : { note: {} },
        };
        const configReply = await dwn.processMessage(
          alice.did,
          (await TestDataGenerator.generateModulesConfigure({ author: alice, moduleDefinition: moduleBDef })).message,
        );
        expect(configReply.status.code).toBe(202);

        // Alice writes a private note in moduleB.
        const seedData = Encoder.stringToBytes('secret note');
        const seedWrite = await RecordsWrite.create({
          signer     : Jws.createSigner(alice),
          module     : moduleB,
          modulePath : 'note',
          dataFormat : 'text/plain',
          data       : seedData,
        });
        expect((await dwn.processMessage(alice.did, seedWrite.message, { dataStream: DataStream.fromBytes(seedData) })).status.code).toBe(202);

        // Alice grants deviceX access ONLY to moduleA (Write and Read).
        const writeGrant = await PermissionsModule.createGrant({
          signer      : Jws.createSigner(alice),
          grantedTo   : deviceX.did,
          dateExpires : Time.createOffsetTimestamp({ seconds: 100 }),
          delegated   : true,
          scope       : { interface: DwnInterfaceName.Records, method: DwnMethodName.Write, module: moduleA },
        });
        const readGrant = await PermissionsModule.createGrant({
          signer      : Jws.createSigner(alice),
          grantedTo   : deviceX.did,
          dateExpires : Time.createOffsetTimestamp({ seconds: 100 }),
          delegated   : true,
          scope       : { interface: DwnInterfaceName.Records, method: DwnMethodName.Read, module: moduleA },
        });

        // Tamper both grants' encodedData from moduleA -> moduleB (exact same byte length!).
        const tamperedWriteBytes = Encoder.objectToBytes({
          ...writeGrant.permissionGrantData,
          scope: { ...writeGrant.permissionGrantData.scope, module: moduleB },
        });
        expect(tamperedWriteBytes.byteLength).toBe(writeGrant.permissionGrantBytes.byteLength);
        const tamperedWriteGrant = {
          ...writeGrant.dataEncodedMessage,
          encodedData: Encoder.bytesToBase64Url(tamperedWriteBytes),
        };

        const tamperedReadBytes = Encoder.objectToBytes({
          ...readGrant.permissionGrantData,
          scope: { ...readGrant.permissionGrantData.scope, module: moduleB },
        });
        expect(tamperedReadBytes.byteLength).toBe(readGrant.permissionGrantBytes.byteLength);
        const tamperedReadGrant = {
          ...readGrant.dataEncodedMessage,
          encodedData: Encoder.bytesToBase64Url(tamperedReadBytes),
        };

        // 1. Tampered RecordsWrite rejected with 401.
        const attackData = Encoder.stringToBytes('injected');
        const attackWrite = await RecordsWrite.create({
          signer         : Jws.createSigner(deviceX),
          delegatedGrant : tamperedWriteGrant,
          module         : moduleB,
          modulePath     : 'note',
          dataFormat     : 'text/plain',
          data           : attackData,
        });
        const writeReply = await dwn.processMessage(alice.did, attackWrite.message, { dataStream: DataStream.fromBytes(attackData) });
        expect(writeReply.status.code).toBe(401);
        expect(writeReply.status.detail).toContain(DwnErrorCode.AuthenticateDelegatedGrantDataCidMismatch);

        // 2. Tampered RecordsRead rejected with 401.
        const attackRead = await RecordsRead.create({
          signer         : Jws.createSigner(deviceX),
          delegatedGrant : tamperedReadGrant,
          filter         : { recordId: seedWrite.message.recordId },
        });
        const readReply = await dwn.processMessage(alice.did, attackRead.message);
        expect(readReply.status.code).toBe(401);
        expect(readReply.status.detail).toContain(DwnErrorCode.AuthenticateDelegatedGrantDataCidMismatch);

        // 3. Tampered RecordsQuery rejected with 401.
        const attackQuery = await RecordsQuery.create({
          signer         : Jws.createSigner(deviceX),
          delegatedGrant : tamperedReadGrant,
          filter         : { module: moduleB, modulePath: 'note' },
        });
        const queryReply = await dwn.processMessage(alice.did, attackQuery.message);
        expect(queryReply.status.code).toBe(401);
        expect(queryReply.status.detail).toContain(DwnErrorCode.AuthenticateDelegatedGrantDataCidMismatch);

        // Sanity: a legitimate untampered delegated Read grant for moduleB still succeeds for both Read and Query.
        const legitimateReadGrant = await PermissionsModule.createGrant({
          signer      : Jws.createSigner(alice),
          grantedTo   : deviceX.did,
          dateExpires : Time.createOffsetTimestamp({ seconds: 100 }),
          delegated   : true,
          scope       : { interface: DwnInterfaceName.Records, method: DwnMethodName.Read, module: moduleB },
        });
        const validRead = await RecordsRead.create({
          signer         : Jws.createSigner(deviceX),
          delegatedGrant : legitimateReadGrant.dataEncodedMessage,
          filter         : { recordId: seedWrite.message.recordId },
        });
        expect((await dwn.processMessage(alice.did, validRead.message)).status.code).toBe(200);

        const validQuery = await RecordsQuery.create({
          signer         : Jws.createSigner(deviceX),
          delegatedGrant : legitimateReadGrant.dataEncodedMessage,
          filter         : { module: moduleB, modulePath: 'note' },
        });
        const validQueryReply = await dwn.processMessage(alice.did, validQuery.message);
        expect(validQueryReply.status.code).toBe(200);
        expect(validQueryReply.entries).toHaveLength(1);
      });

      it('should reject non-initial, wrong-module, and nested embedded grants end-to-end', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        const deviceX = await TestDataGenerator.generateDidKeyPersona();
        const deviceY = await TestDataGenerator.generateDidKeyPersona();

        const moduleUri = 'https://example.com/module/notes';
        const notesModuleDef = {
          module    : moduleUri,
          published : false,
          types     : { note: { dataFormats: ['text/plain'] } },
          structure : { note: {} },
        };
        expect((await dwn.processMessage(
          alice.did,
          (await TestDataGenerator.generateModulesConfigure({ author: alice, moduleDefinition: notesModuleDef })).message,
        )).status.code).toBe(202);

        const initialGrant = await PermissionsModule.createGrant({
          signer      : Jws.createSigner(alice),
          grantedTo   : deviceX.did,
          dateExpires : Time.createOffsetTimestamp({ seconds: 100 }),
          delegated   : true,
          scope       : { interface: DwnInterfaceName.Records, method: DwnMethodName.Write, module: moduleUri },
        });

        // 1. Non-initial grant update embedded in RecordsWrite rejected with 401.
        const grantUpdate = await RecordsWrite.createFrom({
          recordsWriteMessage : initialGrant.recordsWrite.message,
          data                : initialGrant.permissionGrantBytes,
          signer              : Jws.createSigner(alice),
        });
        const nonInitialGrant = {
          ...grantUpdate.message,
          encodedData: initialGrant.dataEncodedMessage.encodedData,
        };
        const payload = Encoder.stringToBytes('note body');
        const writeWithNonInitial = await RecordsWrite.create({
          signer         : Jws.createSigner(deviceX),
          delegatedGrant : nonInitialGrant,
          module         : moduleUri,
          modulePath     : 'note',
          dataFormat     : 'text/plain',
          data           : payload,
        });
        const nonInitialReply = await dwn.processMessage(
          alice.did,
          writeWithNonInitial.message,
          { dataStream: DataStream.fromBytes(payload) },
        );
        expect(nonInitialReply.status.code).toBe(401);
        expect(nonInitialReply.status.detail).toContain(DwnErrorCode.AuthenticateDelegatedGrantNotInitialWrite);

        // 2. Wrong-module record with intact grant bytes rejected.
        const spoofedModuleWrite = await RecordsWrite.create({
          signer     : Jws.createSigner(alice),
          recipient  : deviceX.did,
          module     : 'https://example.com/not-permissions',
          modulePath : PermissionsModule.grantPath,
          dataFormat : 'application/json',
          data       : initialGrant.permissionGrantBytes,
        });
        const wrongModuleGrant = {
          ...spoofedModuleWrite.message,
          encodedData: initialGrant.dataEncodedMessage.encodedData,
        };
        const writeWithWrongModule = await RecordsWrite.create({
          signer         : Jws.createSigner(deviceX),
          delegatedGrant : wrongModuleGrant,
          module         : moduleUri,
          modulePath     : 'note',
          dataFormat     : 'text/plain',
          data           : payload,
        });
        const wrongModuleReply = await dwn.processMessage(
          alice.did,
          writeWithWrongModule.message,
          { dataStream: DataStream.fromBytes(payload) },
        );
        expect(wrongModuleReply.status.code).toBe(400);
        expect(wrongModuleReply.status.detail).toContain(DwnErrorCode.PermissionGrantParseInvalidModule);

        // 3. Nested authorDelegatedGrant (2-hop delegation) rejected.
        const nestedGrantWrite = await RecordsWrite.create({
          signer         : Jws.createSigner(deviceX),
          delegatedGrant : initialGrant.dataEncodedMessage,
          recipient      : deviceY.did,
          module         : PermissionsModule.uri,
          modulePath     : PermissionsModule.grantPath,
          dataFormat     : 'application/json',
          data           : initialGrant.permissionGrantBytes,
          tags           : { module: moduleUri },
        });
        const nestedGrant = {
          ...nestedGrantWrite.message,
          encodedData: initialGrant.dataEncodedMessage.encodedData,
        };
        const writeWithNested = await RecordsWrite.create({
          signer         : Jws.createSigner(deviceY),
          delegatedGrant : nestedGrant,
          module         : moduleUri,
          modulePath     : 'note',
          dataFormat     : 'text/plain',
          data           : payload,
        });
        const nestedReply = await dwn.processMessage(
          alice.did,
          writeWithNested.message,
          { dataStream: DataStream.fromBytes(payload) },
        );
        expect(nestedReply.status.code).toBe(400);
        expect(nestedReply.status.detail).toContain(DwnErrorCode.PermissionGrantParseNestedAuthorDelegatedGrant);
      });
    });
  });
}
