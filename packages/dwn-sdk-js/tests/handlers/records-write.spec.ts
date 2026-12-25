import type { DidResolver } from '@enbox/dids';
import type { EncryptionInput } from '../../src/interfaces/records-write.js';
import type { EventLog } from '../../src/types/subscriptions.js';
import type { Persona } from '../utils/test-data-generator.js';
import type { DataEncodedRecordsWriteMessage, RecordsQueryReplyEntry } from '../../src/types/records-types.js';
import type { DataStore, MessageStore, ResumableTaskStore } from '../../src/index.js';
import type { GenerateFromRecordsWriteOut, GenerateRecordsWriteOutput } from '../utils/test-data-generator.js';
import type { ModuleDefinition, ModuleRuleSet } from '../../src/types/modules-types.js';

import anyoneCollaborateModuleDefinition from '../vectors/module-definitions/anyone-collaborate.json' with { type: 'json' };
import authorCanModuleDefinition from '../vectors/module-definitions/author-can.json' with { type: 'json' };
import credentialIssuanceModuleDefinition from '../vectors/module-definitions/credential-issuance.json' with { type: 'json' };
import dexModuleDefinition from '../vectors/module-definitions/dex.json' with { type: 'json' };
import emailModuleDefinition from '../vectors/module-definitions/email.json' with { type: 'json' };
import friendRoleModuleDefinition from '../vectors/module-definitions/friend-role.json' with { type: 'json' };
import messageModuleDefinition from '../vectors/module-definitions/message.json' with { type: 'json' };
import minimalModuleDefinition from '../vectors/module-definitions/minimal.json' with { type: 'json' };
import nestedModule from '../vectors/module-definitions/nested.json' with { type: 'json' };
import privateModule from '../vectors/module-definitions/private-module.json' with { type: 'json' };
import recipientCanModule from '../vectors/module-definitions/recipient-can.json' with { type: 'json' };
import sinon from 'sinon';
import socialMediaModuleDefinition from '../vectors/module-definitions/social-media.json' with { type: 'json' };
import threadRoleModuleDefinition from '../vectors/module-definitions/thread-role.json' with { type: 'json' };

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';

import { ArrayUtility } from '../../src/utils/array.js';
import { base64url } from 'multiformats/bases/base64';
import { Cid } from '../../src/utils/cid.js';
import { DataStream } from '../../src/utils/data-stream.js';
import { Dwn } from '../../src/dwn.js';
import { Encoder } from '../../src/utils/encoder.js';
import { ENCRYPTION_CONTROL_AUDIENCE_PATH } from '../../src/core/constants.js';
import { ENCRYPTION_CONTROL_DELIVERY_PATH } from '../../src/core/constants.js';
import { EncryptionControlDeliveryRecipientAuthority } from '../../src/types/encryption-types.js';
import { GeneralJwsBuilder } from '../../src/jose/jws/general/builder.js';
import { Jws } from '../../src/utils/jws.js';
import { Message } from '../../src/core/message.js';
import { ModuleAuthorization } from '../../src/core/module-authorization.js';
import { PermissionConditionPublication } from '../../src/types/permission-types.js';
import { RecordsRead } from '../../src/interfaces/records-read.js';
import { RecordsWrite } from '../../src/interfaces/records-write.js';
import { RecordsWriteHandler } from '../../src/handlers/records-write.js';
import { TestEventLog } from '../test-event-stream.js';
import { TestStores } from '../test-stores.js';
import { TestStubGenerator } from '../utils/test-stub-generator.js';
import { Time } from '../../src/utils/time.js';
import { ContentEncryptionAlgorithm, Encryption, KeyAgreementAlgorithm, ROLE_AUDIENCE_DERIVATION_SCHEME } from '../../src/utils/encryption.js';
import { CoreModuleRegistry, DwnConstant, DwnInterfaceName, DwnMethodName, EncryptionModule, KeyDerivationScheme, Modules, PermissionGrant, PermissionsModule, RecordsDelete, RecordsQuery } from '../../src/index.js';
import { DataStoreLevel, MessageStoreLevel } from '../../src/store/level.js';
import { defaultTestModuleDefinition, TestDataGenerator } from '../utils/test-data-generator.js';
import { DidKey, UniversalResolver } from '@enbox/dids';
import { DwnError, DwnErrorCode } from '../../src/core/dwn-error.js';

import { createTestValidationStateReader } from '../utils/test-validation-state-reader.js';
import { grantModulePathWriteAccess } from '../utils/encryption-control-test-utils.js';

type AudienceControlWrite = {
  dataBytes: Uint8Array;
  keyId: string;
  payload: Record<string, unknown>;
  recordsWrite: RecordsWrite;
};

export function testRecordsWriteHandler(): void {
  describe('RecordsWriteHandler.handle()', () => {
    let didResolver: DidResolver;
    let messageStore: MessageStore;
    let dataStore: DataStore;
    let resumableTaskStore: ResumableTaskStore;
    let eventLog: EventLog;
    let dwn: Dwn;

    beforeEach(() => {
      sinon.restore();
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

      async function installEncryptedModule(author: Persona, moduleDefinition: ModuleDefinition): Promise<ModuleDefinition> {
        const encryptedModuleDefinition = await Modules.deriveAndInjectPublicEncryptionKeys(
          moduleDefinition, TestDataGenerator.createModulePathKeyDeriver(author.keyId, author.encryptionKeyPair.privateJwk)
        );
        const moduleConfig = await TestDataGenerator.generateModulesConfigure({
          author,
          moduleDefinition: encryptedModuleDefinition,
        });
        expect((await dwn.processMessage(author.did, moduleConfig.message)).status.code).toBe(202);

        return encryptedModuleDefinition;
      }

      async function createAudienceControlWrite(input: {
        author: Persona;
        contextId?: string;
        dateCreated?: string;
        delegatedGrant?: DataEncodedRecordsWriteMessage;
        parentContextId?: string;
        payloadOverrides?: Record<string, unknown>;
        permissionGrantId?: string;
        module: string;
        moduleRole?: string;
        published?: boolean;
        rolePath: string;
        roleRuleSet: ModuleRuleSet;
        sealKeyId?: string;
        signer?: Persona;
        squash?: true;
        tags?: Record<string, string>;
      }): Promise<AudienceControlWrite> {
        const audiencePublicKeyJwk = input.author.encryptionKeyPair.publicJwk;
        const audienceKeyId = await Encryption.getKeyId(audiencePublicKeyJwk);
        const sealKeyId = input.sealKeyId ?? await Encryption.getKeyId(input.roleRuleSet.$keyAgreement!.publicKeyJwk);
        const payload = {
          module           : input.module,
          rolePath         : input.rolePath,
          contextId        : input.contextId ?? '',
          keyId            : audienceKeyId,
          publicKeyJwk     : audiencePublicKeyJwk,
          sealedPrivateKey : {
            algorithm          : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
            derivationScheme   : 'seal',
            keyId              : sealKeyId,
            ephemeralPublicKey : input.author.encryptionKeyPair.publicJwk,
            encryptedKey       : Encoder.bytesToBase64Url(TestDataGenerator.randomBytes(32)),
          },
          ...input.payloadOverrides,
        };
        const dataBytes = Encoder.objectToBytes(payload);
        const recordsWrite = await RecordsWrite.create({
          data              : dataBytes,
          dataFormat        : 'application/json',
          dateCreated       : input.dateCreated,
          messageTimestamp  : input.dateCreated,
          delegatedGrant    : input.delegatedGrant,
          parentContextId   : input.parentContextId,
          permissionGrantId : input.permissionGrantId,
          module            : input.module,
          modulePath        : ENCRYPTION_CONTROL_AUDIENCE_PATH,
          moduleRole        : input.moduleRole,
          published         : input.published,
          schema            : 'https://identity.foundation/dwn/json-schemas/encryption/audience.json',
          signer            : Jws.createSigner(input.signer ?? input.author),
          squash            : input.squash,
          tags              : {
            module    : input.module,
            rolePath  : input.rolePath,
            contextId : input.contextId ?? '',
            keyId     : audienceKeyId,
            ...input.tags,
          },
        });

        return {
          dataBytes,
          keyId: audienceKeyId,
          payload,
          recordsWrite,
        };
      }

      async function createDeliveryControlWrite(input: {
        author: Persona;
        contextId?: string;
        delegatedGrant?: DataEncodedRecordsWriteMessage;
        keyId: string;
        module: string;
        parentContextId?: string;
        permissionGrantId?: string;
        recipient: string;
        recipientAuthority: string;
        rolePath: string;
        roleRuleSet: ModuleRuleSet;
        signer?: Persona;
        squash?: true;
      }): Promise<{ dataBytes: Uint8Array; recordsWrite: RecordsWrite }> {
        const tags: Record<string, string> = {
          module             : input.module,
          rolePath           : input.rolePath,
          contextId          : input.contextId ?? '',
          keyId              : input.keyId,
          recipientAuthority : input.recipientAuthority,
        };

        const dataBytes = Encoder.objectToBytes({
          module    : input.module,
          rolePath  : input.rolePath,
          contextId : input.contextId ?? '',
          keyId     : input.keyId,
        });
        const recordsWrite = await RecordsWrite.create({
          data            : dataBytes,
          dataFormat      : 'application/json',
          delegatedGrant  : input.delegatedGrant,
          encryptionInput : {
            initializationVector : TestDataGenerator.randomBytes(16),
            key                  : TestDataGenerator.randomBytes(32),
            keyEncryptionInputs  : [{
              algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
              keyId            : await Encryption.getKeyId(input.roleRuleSet.$keyAgreement!.publicKeyJwk),
              publicKey        : input.roleRuleSet.$keyAgreement!.publicKeyJwk,
              derivationScheme : KeyDerivationScheme.ModulePath,
            }],
          },
          module            : input.module,
          modulePath        : ENCRYPTION_CONTROL_DELIVERY_PATH,
          parentContextId   : input.parentContextId,
          permissionGrantId : input.permissionGrantId,
          recipient         : input.recipient,
          schema            : 'https://identity.foundation/dwn/json-schemas/encryption/delivery.json',
          signer            : Jws.createSigner(input.signer ?? input.author),
          squash            : input.squash,
          tags,
        });

        return { dataBytes, recordsWrite };
      }

      it('should dispatch preProcessWrite hook via CoreModuleRegistry and abort before storage on failure', async () => {
        // Register a mock core module whose preProcessWrite hook throws.
        // Verify that authorization completes but processMessageWithDataStream is never reached.
        const alice = await TestDataGenerator.generateDidKeyPersona();
        await TestDataGenerator.installDefaultTestModule(dwn, alice);

        const authorizationSpy = sinon.spy(RecordsWriteHandler.prototype as any, 'authorizeRecordsWrite');
        const processDataStreamSpy = sinon.spy(RecordsWriteHandler.prototype as any, 'processMessageWithDataStream');

        // Register a mock core module that matches the default test module's URI
        const coreModules: CoreModuleRegistry = (dwn as any)._coreModules;
        const moduleUri = defaultTestModuleDefinition.module;
        coreModules.register({
          uri             : moduleUri,
          definition      : defaultTestModuleDefinition,
          preProcessWrite : (): Promise<void> => {
            throw new DwnError(
              DwnErrorCode.PermissionsModuleValidateScopeModuleMismatch, 'mock pre-process failure',
            );
          },
          mapErrorToStatusCode: (code: string): number | undefined => {
            return code.startsWith('PermissionsModuleValidate') ? 400 : undefined;
          },
        });

        const { message, dataStream } = await TestDataGenerator.generateRecordsWrite({ author: alice });
        const reply = await dwn.processMessage(alice.did, message, { dataStream });
        expect(reply.status.code).toBe(400);

        expect(authorizationSpy.calledOnce).toBe(true);
        expect(processDataStreamSpy.called).toBe(false);

        // Cleanup: unregister the mock so it doesn't affect other tests
        (coreModules as any)._modules.delete(moduleUri);
      });

      it('should accept tenant-authored audience control records at the reserved source-module path', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();

        const moduleDefinition: ModuleDefinition = {
          module    : 'http://encryption-control-audience-accepted.xyz',
          published : false,
          types     : {
            member  : { schema: 'http://member-schema', dataFormats: ['application/json'] },
            message : { schema: 'http://message-schema', dataFormats: ['text/plain'] },
          },
          structure: {
            member  : { $role: true },
            message : {},
          },
        };
        const encryptedModuleDefinition = await installEncryptedModule(alice, moduleDefinition);
        const roleRuleSet = encryptedModuleDefinition.structure.member as ModuleRuleSet;
        const audience = await createAudienceControlWrite({
          author   : alice,
          module   : moduleDefinition.module,
          rolePath : 'member',
          roleRuleSet,
        });

        const reply = await dwn.processMessage(alice.did, audience.recordsWrite.message, { dataStream: DataStream.fromBytes(audience.dataBytes) });

        expect(reply.status.code).toBe(202);
      });

      it('should reject published encryption control records', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();

        const moduleDefinition: ModuleDefinition = {
          module    : 'http://encryption-control-published-rejected.xyz',
          published : false,
          types     : {
            member: { schema: 'http://member-schema', dataFormats: ['application/json'] },
          },
          structure: {
            member: { $role: true },
          },
        };
        const encryptedModuleDefinition = await installEncryptedModule(alice, moduleDefinition);
        const audience = await createAudienceControlWrite({
          author      : alice,
          module      : moduleDefinition.module,
          published   : true,
          rolePath    : 'member',
          roleRuleSet : encryptedModuleDefinition.structure.member as ModuleRuleSet,
        });

        const reply = await dwn.processMessage(alice.did, audience.recordsWrite.message, { dataStream: DataStream.fromBytes(audience.dataBytes) });
        expect(reply.status.code).toBe(400);
        expect(reply.status.detail).toContain(DwnErrorCode.EncryptionControlValidateUnexpectedRecord);
      });

      it('should reject dataless and update attempts for immutable audience control records', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();

        const moduleDefinition: ModuleDefinition = {
          module    : 'http://encryption-control-audience-immutable.xyz',
          published : false,
          types     : {
            member: { schema: 'http://member-schema', dataFormats: ['application/json'] },
          },
          structure: {
            member: { $role: true },
          },
        };
        const encryptedModuleDefinition = await installEncryptedModule(alice, moduleDefinition);
        const roleRuleSet = encryptedModuleDefinition.structure.member as ModuleRuleSet;
        const audience = await createAudienceControlWrite({
          author   : alice,
          module   : moduleDefinition.module,
          rolePath : 'member',
          roleRuleSet,
        });
        expect(
          (await dwn.processMessage(alice.did, audience.recordsWrite.message, { dataStream: DataStream.fromBytes(audience.dataBytes) })).status.code
        ).toBe(202);

        const updateData = Encoder.objectToBytes({ ...audience.payload, publicKeyJwk: roleRuleSet.$keyAgreement!.publicKeyJwk });
        const update = await RecordsWrite.createFrom({
          data                : updateData,
          recordsWriteMessage : audience.recordsWrite.message,
          signer              : Jws.createSigner(alice),
        });
        const updateReply = await dwn.processMessage(alice.did, update.message, { dataStream: DataStream.fromBytes(updateData) });
        expect(updateReply.status.code).toBe(400);
        expect(updateReply.status.detail).toContain(DwnErrorCode.EncryptionControlValidateUnexpectedRecord);

        const datalessAudience = await createAudienceControlWrite({
          author   : alice,
          module   : moduleDefinition.module,
          rolePath : 'member',
          roleRuleSet,
        });
        const datalessReply = await dwn.processMessage(alice.did, datalessAudience.recordsWrite.message);
        expect(datalessReply.status.code).toBe(400);
        expect(datalessReply.status.detail).toContain(DwnErrorCode.EncryptionControlValidateUnexpectedRecord);
      });

      it('should reject audience control records whose seal keyId does not match the role path key', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        const bob = await TestDataGenerator.generateDidKeyPersona();

        const moduleDefinition: ModuleDefinition = {
          module    : 'http://encryption-control-audience-seal-mismatch.xyz',
          published : false,
          types     : {
            member: { schema: 'http://member-schema', dataFormats: ['application/json'] },
          },
          structure: {
            member: { $role: true },
          },
        };
        const encryptedModuleDefinition = await installEncryptedModule(alice, moduleDefinition);
        const roleRuleSet = encryptedModuleDefinition.structure.member as ModuleRuleSet;
        const audience = await createAudienceControlWrite({
          author    : alice,
          module    : moduleDefinition.module,
          rolePath  : 'member',
          roleRuleSet,
          sealKeyId : await Encryption.getKeyId(bob.encryptionKeyPair.publicJwk),
        });

        const reply = await dwn.processMessage(alice.did, audience.recordsWrite.message, { dataStream: DataStream.fromBytes(audience.dataBytes) });

        expect(reply.status.code).toBe(400);
        expect(reply.status.detail).toContain(DwnErrorCode.EncryptionControlValidateAudienceSealKeyIdMismatch);
      });

      it('should reject malformed audience control tags as bad input before authorization', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();

        const dataBytes = Encoder.objectToBytes({
          module           : 'http://encryption-control-audience-malformed-tags.xyz',
          rolePath         : 'member',
          contextId        : '',
          keyId            : await Encryption.getKeyId(alice.encryptionKeyPair.publicJwk),
          publicKeyJwk     : alice.encryptionKeyPair.publicJwk,
          sealedPrivateKey : {
            algorithm          : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
            derivationScheme   : 'seal',
            keyId              : await Encryption.getKeyId(alice.encryptionKeyPair.publicJwk),
            ephemeralPublicKey : alice.encryptionKeyPair.publicJwk,
            encryptedKey       : Encoder.bytesToBase64Url(TestDataGenerator.randomBytes(32)),
          },
        });
        const audience = await RecordsWrite.create({
          data       : dataBytes,
          dataFormat : 'application/json',
          module     : 'http://encryption-control-audience-malformed-tags.xyz',
          modulePath : ENCRYPTION_CONTROL_AUDIENCE_PATH,
          schema     : 'https://identity.foundation/dwn/json-schemas/encryption/audience.json',
          signer     : Jws.createSigner(alice),
          tags       : {
            module    : 'http://encryption-control-audience-malformed-tags.xyz',
            rolePath  : 'member',
            contextId : '',
          },
        });

        const reply = await dwn.processMessage(alice.did, audience.message, { dataStream: DataStream.fromBytes(dataBytes) });

        expect(reply.status.code).toBe(400);
        expect(reply.status.detail).toContain(DwnErrorCode.EncryptionControlValidateAudienceMissingRequiredTag);
      });

      it('should reject delivery control records that reference a missing audience', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();

        const moduleDefinition: ModuleDefinition = {
          module    : 'http://encryption-control-delivery-missing-audience.xyz',
          published : false,
          types     : {
            member: { schema: 'http://member-schema', dataFormats: ['application/json'] },
          },
          structure: {
            member: { $role: true },
          },
        };
        const encryptedModuleDefinition = await installEncryptedModule(alice, moduleDefinition);
        const roleRuleSet = encryptedModuleDefinition.structure.member as ModuleRuleSet;
        const rolePublicKey = roleRuleSet.$keyAgreement!.publicKeyJwk;
        const missingAudienceKeyId = await Encryption.getKeyId(alice.encryptionKeyPair.publicJwk);
        const dataBytes = Encoder.objectToBytes({ encrypted: true });
        const delivery = await RecordsWrite.create({
          data            : dataBytes,
          dataFormat      : 'application/json',
          encryptionInput : {
            initializationVector : TestDataGenerator.randomBytes(16),
            key                  : TestDataGenerator.randomBytes(32),
            keyEncryptionInputs  : [{
              algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
              keyId            : await Encryption.getKeyId(rolePublicKey),
              publicKey        : rolePublicKey,
              derivationScheme : KeyDerivationScheme.ModulePath,
            }],
          },
          module     : moduleDefinition.module,
          modulePath : ENCRYPTION_CONTROL_DELIVERY_PATH,
          recipient  : alice.did,
          schema     : 'https://identity.foundation/dwn/json-schemas/encryption/delivery.json',
          signer     : Jws.createSigner(alice),
          tags       : {
            module             : moduleDefinition.module,
            rolePath           : 'member',
            contextId          : '',
            keyId              : missingAudienceKeyId,
            recipientAuthority : 'roleHolder',
          },
        });

        const reply = await dwn.processMessage(alice.did, delivery.message, { dataStream: DataStream.fromBytes(dataBytes) });

        expect(reply.status.code).toBe(400);
        expect(reply.status.detail).toContain(DwnErrorCode.EncryptionControlValidateDeliveryAudienceMissing);
      });

      it('should reject author-delegated audience control writes when the grant does not cover the role path', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        const bob = await TestDataGenerator.generateDidKeyPersona();

        const moduleDefinition: ModuleDefinition = {
          module    : 'http://encryption-control-author-delegate-rejected.xyz',
          published : false,
          types     : {
            member  : { schema: 'http://member-schema', dataFormats: ['application/json'] },
            message : { schema: 'http://message-schema', dataFormats: ['text/plain'] },
          },
          structure: {
            member  : { $role: true },
            message : {},
          },
        };
        const encryptedModuleDefinition = await Modules.deriveAndInjectPublicEncryptionKeys(
          moduleDefinition, TestDataGenerator.createModulePathKeyDeriver(alice.keyId, alice.encryptionKeyPair.privateJwk)
        );
        const moduleConfig = await TestDataGenerator.generateModulesConfigure({
          author           : alice,
          moduleDefinition : encryptedModuleDefinition,
        });
        expect((await dwn.processMessage(alice.did, moduleConfig.message)).status.code).toBe(202);

        const grant = await TestDataGenerator.generateGrantCreate({
          author    : alice,
          grantedTo : bob,
          delegated : true,
          scope     : {
            interface  : DwnInterfaceName.Records,
            method     : DwnMethodName.Write,
            module     : moduleDefinition.module,
            modulePath : 'message',
          },
        });
        expect((await dwn.processMessage(alice.did, grant.message, { dataStream: grant.dataStream })).status.code).toBe(202);

        const roleRuleSet = encryptedModuleDefinition.structure.member as ModuleRuleSet;
        const audiencePublicKeyJwk = alice.encryptionKeyPair.publicJwk;
        const audienceKeyId = await Encryption.getKeyId(audiencePublicKeyJwk);
        const sealKeyId = await Encryption.getKeyId(roleRuleSet.$keyAgreement!.publicKeyJwk);
        const dataBytes = Encoder.objectToBytes({
          module           : moduleDefinition.module,
          rolePath         : 'member',
          contextId        : '',
          keyId            : audienceKeyId,
          publicKeyJwk     : audiencePublicKeyJwk,
          sealedPrivateKey : {
            algorithm          : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
            derivationScheme   : 'seal',
            keyId              : sealKeyId,
            ephemeralPublicKey : alice.encryptionKeyPair.publicJwk,
            encryptedKey       : Encoder.bytesToBase64Url(TestDataGenerator.randomBytes(32)),
          },
        });
        const audience = await RecordsWrite.create({
          data           : dataBytes,
          dataFormat     : 'application/json',
          delegatedGrant : grant.dataEncodedMessage,
          module         : moduleDefinition.module,
          modulePath     : ENCRYPTION_CONTROL_AUDIENCE_PATH,
          schema         : 'https://identity.foundation/dwn/json-schemas/encryption/audience.json',
          signer         : Jws.createSigner(bob),
          tags           : {
            module    : moduleDefinition.module,
            rolePath  : 'member',
            contextId : '',
            keyId     : audienceKeyId,
          },
        });

        const reply = await dwn.processMessage(alice.did, audience.message, { dataStream: DataStream.fromBytes(dataBytes) });

        expect(reply.status.code).toBe(401);
        expect(reply.status.detail).toContain(DwnErrorCode.EncryptionControlValidateAudienceWriterUnauthorized);
      });

      it('should accept audience control records from authorized non-tenant role creators', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        const bob = await TestDataGenerator.generateDidKeyPersona();
        const carol = await TestDataGenerator.generateDidKeyPersona();

        const roleModule: ModuleDefinition = {
          module    : 'http://encryption-control-audience-role-writer.xyz',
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
        const encryptedRoleModule = await installEncryptedModule(alice, roleModule);
        const memberRoleRuleSet = encryptedRoleModule.structure.member as ModuleRuleSet;
        const adminRole = await TestDataGenerator.generateRecordsWrite({
          author     : alice,
          data       : Encoder.stringToBytes('bob is an admin'),
          dataFormat : 'application/json',
          module     : roleModule.module,
          modulePath : 'admin',
          recipient  : bob.did,
          schema     : 'http://admin-schema',
        });
        expect((await dwn.processMessage(alice.did, adminRole.message, { dataStream: adminRole.dataStream })).status.code).toBe(202);

        const roleAudience = await createAudienceControlWrite({
          author      : bob,
          module      : roleModule.module,
          moduleRole  : 'admin',
          rolePath    : 'member',
          roleRuleSet : memberRoleRuleSet,
        });
        expect(
          (await dwn.processMessage(alice.did, roleAudience.recordsWrite.message, {
            dataStream: DataStream.fromBytes(roleAudience.dataBytes),
          })).status.code
        ).toBe(202);

        const grantModule: ModuleDefinition = {
          module    : 'http://encryption-control-audience-delegated-writer.xyz',
          published : false,
          types     : {
            member: { schema: 'http://member-schema', dataFormats: ['application/json'] },
          },
          structure: {
            member: { $role: true },
          },
        };
        const encryptedGrantModule = await installEncryptedModule(alice, grantModule);
        const grantRoleRuleSet = encryptedGrantModule.structure.member as ModuleRuleSet;
        const grant = await TestDataGenerator.generateGrantCreate({
          author    : alice,
          grantedTo : carol,
          delegated : true,
          scope     : {
            interface  : DwnInterfaceName.Records,
            method     : DwnMethodName.Write,
            module     : grantModule.module,
            modulePath : 'member',
          },
        });
        expect((await dwn.processMessage(alice.did, grant.message, { dataStream: grant.dataStream })).status.code).toBe(202);

        const delegatedAudience = await createAudienceControlWrite({
          author         : alice,
          delegatedGrant : grant.dataEncodedMessage,
          module         : grantModule.module,
          rolePath       : 'member',
          roleRuleSet    : grantRoleRuleSet,
          signer         : carol,
        });
        expect(
          (await dwn.processMessage(alice.did, delegatedAudience.recordsWrite.message, {
            dataStream: DataStream.fromBytes(delegatedAudience.dataBytes),
          })).status.code
        ).toBe(202);

        const directGrant = await TestDataGenerator.generateGrantCreate({
          author    : alice,
          grantedTo : bob,
          scope     : {
            interface  : DwnInterfaceName.Records,
            method     : DwnMethodName.Write,
            module     : grantModule.module,
            modulePath : 'member',
          },
        });
        expect((await dwn.processMessage(alice.did, directGrant.message, { dataStream: directGrant.dataStream })).status.code).toBe(202);

        const directGrantAudience = await createAudienceControlWrite({
          author            : bob,
          permissionGrantId : directGrant.message.recordId,
          module            : grantModule.module,
          rolePath          : 'member',
          roleRuleSet       : grantRoleRuleSet,
        });
        expect(
          (await dwn.processMessage(alice.did, directGrantAudience.recordsWrite.message, {
            dataStream: DataStream.fromBytes(directGrantAudience.dataBytes),
          })).status.code
        ).toBe(202);
      });

      it('should reject control records from a delegate whose grantor may not create the role', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        const bob = await TestDataGenerator.generateDidKeyPersona();
        const eve = await TestDataGenerator.generateDidKeyPersona();
        const eveDelegate = await TestDataGenerator.generateDidKeyPersona();

        const moduleDefinition: ModuleDefinition = {
          module    : 'http://encryption-control-self-issued-delegate.xyz',
          published : false,
          types     : {
            member: { schema: 'http://member-schema', dataFormats: ['application/json'] },
          },
          structure: {
            member: { $role: true },
          },
        };
        const encryptedModuleDefinition = await installEncryptedModule(alice, moduleDefinition);
        const memberRuleSet = encryptedModuleDefinition.structure.member as ModuleRuleSet;
        const tenantAudience = await createAudienceControlWrite({
          author      : alice,
          module      : moduleDefinition.module,
          rolePath    : 'member',
          roleRuleSet : memberRuleSet,
        });
        expect((await dwn.processMessage(alice.did, tenantAudience.recordsWrite.message, {
          dataStream: DataStream.fromBytes(tenantAudience.dataBytes),
        })).status.code).toBe(202);
        const memberRole = await TestDataGenerator.generateRecordsWrite({
          author     : alice,
          data       : Encoder.stringToBytes('bob is a member'),
          dataFormat : 'application/json',
          module     : moduleDefinition.module,
          modulePath : 'member',
          recipient  : bob.did,
          schema     : 'http://member-schema',
        });
        expect((await dwn.processMessage(alice.did, memberRole.message, { dataStream: memberRole.dataStream })).status.code).toBe(202);

        // Eve issues herself a delegated grant covering the role path; it proves only that her delegate signs for her.
        const selfIssuedGrant = await TestDataGenerator.generateGrantCreate({
          author    : eve,
          grantedTo : eveDelegate,
          delegated : true,
          scope     : {
            interface  : DwnInterfaceName.Records,
            method     : DwnMethodName.Write,
            module     : moduleDefinition.module,
            modulePath : 'member',
          },
        });

        const delegatedAudience = await createAudienceControlWrite({
          author         : eve,
          delegatedGrant : selfIssuedGrant.dataEncodedMessage,
          module         : moduleDefinition.module,
          rolePath       : 'member',
          roleRuleSet    : memberRuleSet,
          signer         : eveDelegate,
        });
        const audienceReply = await dwn.processMessage(alice.did, delegatedAudience.recordsWrite.message, {
          dataStream: DataStream.fromBytes(delegatedAudience.dataBytes),
        });
        expect(audienceReply.status.code).toBe(401);
        expect(audienceReply.status.detail).toContain(DwnErrorCode.EncryptionControlValidateAudienceWriterUnauthorized);

        const delegatedDelivery = await createDeliveryControlWrite({
          author             : eve,
          delegatedGrant     : selfIssuedGrant.dataEncodedMessage,
          keyId              : tenantAudience.keyId,
          module             : moduleDefinition.module,
          recipient          : bob.did,
          recipientAuthority : EncryptionControlDeliveryRecipientAuthority.RoleHolder,
          rolePath           : 'member',
          roleRuleSet        : memberRuleSet,
          signer             : eveDelegate,
        });
        const deliveryReply = await dwn.processMessage(alice.did, delegatedDelivery.recordsWrite.message, {
          dataStream: DataStream.fromBytes(delegatedDelivery.dataBytes),
        });
        expect(deliveryReply.status.code).toBe(401);
        expect(deliveryReply.status.detail).toContain(DwnErrorCode.EncryptionControlValidateAudienceWriterUnauthorized);
      });

      it('should accept control records from the delegate of a role creator invoking its role', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        const bob = await TestDataGenerator.generateDidKeyPersona();
        const bobDelegate = await TestDataGenerator.generateDidKeyPersona();

        const moduleDefinition: ModuleDefinition = {
          module    : 'http://encryption-control-role-creator-delegate.xyz',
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
        const encryptedModuleDefinition = await installEncryptedModule(alice, moduleDefinition);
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

        const delegatedGrant = await TestDataGenerator.generateGrantCreate({
          author    : bob,
          grantedTo : bobDelegate,
          delegated : true,
          scope     : {
            interface  : DwnInterfaceName.Records,
            method     : DwnMethodName.Write,
            module     : moduleDefinition.module,
            modulePath : 'member',
          },
        });
        const delegatedAudience = await createAudienceControlWrite({
          author         : bob,
          delegatedGrant : delegatedGrant.dataEncodedMessage,
          module         : moduleDefinition.module,
          moduleRole     : 'admin',
          rolePath       : 'member',
          roleRuleSet    : encryptedModuleDefinition.structure.member as ModuleRuleSet,
          signer         : bobDelegate,
        });
        const reply = await dwn.processMessage(alice.did, delegatedAudience.recordsWrite.message, {
          dataStream: DataStream.fromBytes(delegatedAudience.dataBytes),
        });
        expect(reply.status.code).toBe(202);
      });

      it('should accept a tenant delegate control record that also invokes its delegated grant by permissionGrantId', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        const appDelegate = await TestDataGenerator.generateDidKeyPersona();

        const moduleDefinition: ModuleDefinition = {
          module    : 'http://encryption-control-tenant-delegate-grant-reference.xyz',
          published : false,
          types     : {
            member: { schema: 'http://member-schema', dataFormats: ['application/json'] },
          },
          structure: {
            member: { $role: true },
          },
        };
        const encryptedModuleDefinition = await installEncryptedModule(alice, moduleDefinition);
        const grant = await TestDataGenerator.generateGrantCreate({
          author    : alice,
          grantedTo : appDelegate,
          delegated : true,
          scope     : {
            interface  : DwnInterfaceName.Records,
            method     : DwnMethodName.Write,
            module     : moduleDefinition.module,
            modulePath : 'member',
          },
        });
        expect((await dwn.processMessage(alice.did, grant.message, { dataStream: grant.dataStream })).status.code).toBe(202);

        // The invoked grant names the delegate, not Alice, but Alice as tenant needs no grant at all.
        const audience = await createAudienceControlWrite({
          author            : alice,
          delegatedGrant    : grant.dataEncodedMessage,
          permissionGrantId : grant.message.recordId,
          module            : moduleDefinition.module,
          rolePath          : 'member',
          roleRuleSet       : encryptedModuleDefinition.structure.member as ModuleRuleSet,
          signer            : appDelegate,
        });
        const reply = await dwn.processMessage(alice.did, audience.recordsWrite.message, {
          dataStream: DataStream.fromBytes(audience.dataBytes),
        });
        expect(reply.status.code).toBe(202);
      });

      it('should authorize a collaborator delegate writing control records through a tenant write grant', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        const bob = await TestDataGenerator.generateDidKeyPersona();
        const bobDelegate = await TestDataGenerator.generateDidKeyPersona();
        const carol = await TestDataGenerator.generateDidKeyPersona();

        const moduleDefinition: ModuleDefinition = {
          module    : 'http://encryption-control-collaborator-grant-delegate.xyz',
          published : false,
          types     : {
            member : { schema: 'http://member-schema', dataFormats: ['application/json'] },
            other  : { schema: 'http://other-schema', dataFormats: ['application/json'] },
          },
          structure: {
            member : { $role: true },
            other  : {},
          },
        };
        const encryptedModuleDefinition = await installEncryptedModule(alice, moduleDefinition);
        const memberRuleSet = encryptedModuleDefinition.structure.member as ModuleRuleSet;

        const memberRole = await TestDataGenerator.generateRecordsWrite({
          author     : alice,
          data       : Encoder.stringToBytes('carol is a member'),
          dataFormat : 'application/json',
          module     : moduleDefinition.module,
          modulePath : 'member',
          recipient  : carol.did,
          schema     : 'http://member-schema',
        });
        expect((await dwn.processMessage(alice.did, memberRole.message, { dataStream: memberRole.dataStream })).status.code).toBe(202);

        const grantExpiry = Time.createOffsetTimestamp({ seconds: 60 });
        const coveringTenantGrant = await TestDataGenerator.generateGrantCreate({
          author      : alice,
          dateExpires : grantExpiry,
          grantedTo   : bob,
          scope       : {
            interface  : DwnInterfaceName.Records,
            method     : DwnMethodName.Write,
            module     : moduleDefinition.module,
            modulePath : 'member',
          },
        });
        expect((await dwn.processMessage(
          alice.did, coveringTenantGrant.message, { dataStream: coveringTenantGrant.dataStream }
        )).status.code).toBe(202);

        const narrowTenantGrant = await TestDataGenerator.generateGrantCreate({
          author    : alice,
          grantedTo : bob,
          scope     : {
            interface  : DwnInterfaceName.Records,
            method     : DwnMethodName.Write,
            module     : moduleDefinition.module,
            modulePath : 'other',
          },
        });
        expect((await dwn.processMessage(
          alice.did, narrowTenantGrant.message, { dataStream: narrowTenantGrant.dataStream }
        )).status.code).toBe(202);

        const coveringDelegateGrant = await TestDataGenerator.generateGrantCreate({
          author      : bob,
          dateExpires : grantExpiry,
          grantedTo   : bobDelegate,
          delegated   : true,
          scope       : {
            interface  : DwnInterfaceName.Records,
            method     : DwnMethodName.Write,
            module     : moduleDefinition.module,
            modulePath : 'member',
          },
        });
        const narrowDelegateGrant = await TestDataGenerator.generateGrantCreate({
          author    : bob,
          grantedTo : bobDelegate,
          delegated : true,
          scope     : {
            interface  : DwnInterfaceName.Records,
            method     : DwnMethodName.Write,
            module     : moduleDefinition.module,
            modulePath : 'other',
          },
        });
        const readOnlyDelegateGrant = await TestDataGenerator.generateGrantCreate({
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

        // Both delegated grant and tenant grant covering `member` -> accepted for audience and delivery.
        const acceptedAudience = await createAudienceControlWrite({
          author            : bob,
          delegatedGrant    : coveringDelegateGrant.dataEncodedMessage,
          permissionGrantId : coveringTenantGrant.message.recordId,
          module            : moduleDefinition.module,
          rolePath          : 'member',
          roleRuleSet       : memberRuleSet,
          signer            : bobDelegate,
        });
        expect((await dwn.processMessage(alice.did, acceptedAudience.recordsWrite.message, {
          dataStream: DataStream.fromBytes(acceptedAudience.dataBytes),
        })).status.code).toBe(202);

        const acceptedDelivery = await createDeliveryControlWrite({
          author             : bob,
          delegatedGrant     : coveringDelegateGrant.dataEncodedMessage,
          permissionGrantId  : coveringTenantGrant.message.recordId,
          keyId              : acceptedAudience.keyId,
          module             : moduleDefinition.module,
          recipient          : carol.did,
          recipientAuthority : EncryptionControlDeliveryRecipientAuthority.RoleHolder,
          rolePath           : 'member',
          roleRuleSet        : memberRuleSet,
          signer             : bobDelegate,
        });
        expect((await dwn.processMessage(alice.did, acceptedDelivery.recordsWrite.message, {
          dataStream: DataStream.fromBytes(acceptedDelivery.dataBytes),
        })).status.code).toBe(202);

        // Narrow delegated grant + covering tenant grant -> 401.
        const narrowDelegateAudience = await createAudienceControlWrite({
          author            : bob,
          delegatedGrant    : narrowDelegateGrant.dataEncodedMessage,
          permissionGrantId : coveringTenantGrant.message.recordId,
          module            : moduleDefinition.module,
          rolePath          : 'member',
          roleRuleSet       : memberRuleSet,
          signer            : bobDelegate,
        });
        const narrowDelegateReply = await dwn.processMessage(alice.did, narrowDelegateAudience.recordsWrite.message, {
          dataStream: DataStream.fromBytes(narrowDelegateAudience.dataBytes),
        });
        expect(narrowDelegateReply.status.code).toBe(401);
        expect(narrowDelegateReply.status.detail).toContain(DwnErrorCode.EncryptionControlValidateAudienceWriterUnauthorized);

        // Covering delegated grant + narrow tenant grant -> 401.
        const narrowTenantAudience = await createAudienceControlWrite({
          author            : bob,
          delegatedGrant    : coveringDelegateGrant.dataEncodedMessage,
          permissionGrantId : narrowTenantGrant.message.recordId,
          module            : moduleDefinition.module,
          rolePath          : 'member',
          roleRuleSet       : memberRuleSet,
          signer            : bobDelegate,
        });
        const narrowTenantReply = await dwn.processMessage(alice.did, narrowTenantAudience.recordsWrite.message, {
          dataStream: DataStream.fromBytes(narrowTenantAudience.dataBytes),
        });
        expect(narrowTenantReply.status.code).toBe(401);
        expect(narrowTenantReply.status.detail).toContain(DwnErrorCode.EncryptionControlValidateAudienceWriterUnauthorized);

        // Wrong-method delegated grant (`Records.Read` on write) -> 401 GrantAuthorizationMethodMismatch.
        const readMethodAudience = await createAudienceControlWrite({
          author            : bob,
          delegatedGrant    : readOnlyDelegateGrant.dataEncodedMessage,
          permissionGrantId : coveringTenantGrant.message.recordId,
          module            : moduleDefinition.module,
          rolePath          : 'member',
          roleRuleSet       : memberRuleSet,
          signer            : bobDelegate,
        });
        const readMethodReply = await dwn.processMessage(alice.did, readMethodAudience.recordsWrite.message, {
          dataStream: DataStream.fromBytes(readMethodAudience.dataBytes),
        });
        expect(readMethodReply.status.code).toBe(401);
        expect(readMethodReply.status.detail).toContain(DwnErrorCode.GrantAuthorizationMethodMismatch);

        // Revoking Bob's tenant grant rejects subsequent control writes from Bob's delegate with 401.
        const revocation = await PermissionsModule.createRevocation({
          grant  : PermissionGrant.parse(coveringTenantGrant.dataEncodedMessage),
          signer : Jws.createSigner(alice),
        });
        expect((await dwn.processMessage(
          alice.did, revocation.recordsWrite.message, { dataStream: DataStream.fromBytes(revocation.permissionRevocationBytes) }
        )).status.code).toBe(202);

        const revokedAudience = await createAudienceControlWrite({
          author            : bob,
          dateCreated       : Time.createOffsetTimestamp({ seconds: 10 }),
          delegatedGrant    : coveringDelegateGrant.dataEncodedMessage,
          permissionGrantId : coveringTenantGrant.message.recordId,
          module            : moduleDefinition.module,
          rolePath          : 'member',
          roleRuleSet       : memberRuleSet,
          signer            : bobDelegate,
        });
        const revokedReply = await dwn.processMessage(alice.did, revokedAudience.recordsWrite.message, {
          dataStream: DataStream.fromBytes(revokedAudience.dataBytes),
        });
        expect(revokedReply.status.code).toBe(401);
        expect(revokedReply.status.detail).toContain(DwnErrorCode.GrantAuthorizationGrantRevoked);
      });

      it('should enforce role-path scope coverage on ownerDelegatedGrant control writes', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        const bob = await TestDataGenerator.generateDidKeyPersona();
        const carol = await TestDataGenerator.generateDidKeyPersona();
        const ownerDelegate = await TestDataGenerator.generateDidKeyPersona();

        const moduleDefinition: ModuleDefinition = {
          module    : 'http://encryption-control-owner-delegated-grant.xyz',
          published : false,
          types     : {
            member : { schema: 'http://member-schema', dataFormats: ['application/json'] },
            other  : { schema: 'http://other-schema', dataFormats: ['application/json'] },
          },
          structure: {
            member : { $role: true },
            other  : {},
          },
        };
        const encryptedModuleDefinition = await installEncryptedModule(alice, moduleDefinition);
        const memberRuleSet = encryptedModuleDefinition.structure.member as ModuleRuleSet;

        const memberRole = await TestDataGenerator.generateRecordsWrite({
          author     : alice,
          data       : Encoder.stringToBytes('carol is a member'),
          dataFormat : 'application/json',
          module     : moduleDefinition.module,
          modulePath : 'member',
          recipient  : carol.did,
          schema     : 'http://member-schema',
        });
        expect((await dwn.processMessage(alice.did, memberRole.message, { dataStream: memberRole.dataStream })).status.code).toBe(202);

        const unrelatedOwnerGrant = await TestDataGenerator.generateGrantCreate({
          author    : alice,
          grantedTo : ownerDelegate,
          delegated : true,
          scope     : {
            interface  : DwnInterfaceName.Records,
            method     : DwnMethodName.Write,
            module     : moduleDefinition.module,
            modulePath : 'other',
          },
        });
        expect((await dwn.processMessage(
          alice.did, unrelatedOwnerGrant.message, { dataStream: unrelatedOwnerGrant.dataStream }
        )).status.code).toBe(202);

        const coveringOwnerGrant = await TestDataGenerator.generateGrantCreate({
          author    : alice,
          grantedTo : ownerDelegate,
          delegated : true,
          scope     : {
            interface  : DwnInterfaceName.Records,
            method     : DwnMethodName.Write,
            module     : moduleDefinition.module,
            modulePath : 'member',
          },
        });
        expect((await dwn.processMessage(
          alice.did, coveringOwnerGrant.message, { dataStream: coveringOwnerGrant.dataStream }
        )).status.code).toBe(202);

        // Bob is an external author with no role or grant; ownerDelegate co-signing under an unrelated
        // scope must be rejected, while co-signing under a grant covering `member` must succeed.
        const rejectedAudience = await createAudienceControlWrite({
          author      : bob,
          module      : moduleDefinition.module,
          rolePath    : 'member',
          roleRuleSet : memberRuleSet,
        });
        await rejectedAudience.recordsWrite.signAsOwnerDelegate(
          Jws.createSigner(ownerDelegate),
          unrelatedOwnerGrant.dataEncodedMessage,
        );
        const rejectedAudienceReply = await dwn.processMessage(alice.did, rejectedAudience.recordsWrite.message, {
          dataStream: DataStream.fromBytes(rejectedAudience.dataBytes),
        });
        expect(rejectedAudienceReply.status.code).toBe(401);
        expect(rejectedAudienceReply.status.detail).toContain(DwnErrorCode.EncryptionControlValidateAudienceWriterUnauthorized);

        const acceptedAudience = await createAudienceControlWrite({
          author      : bob,
          module      : moduleDefinition.module,
          rolePath    : 'member',
          roleRuleSet : memberRuleSet,
        });
        await acceptedAudience.recordsWrite.signAsOwnerDelegate(
          Jws.createSigner(ownerDelegate),
          coveringOwnerGrant.dataEncodedMessage,
        );
        const acceptedAudienceReply = await dwn.processMessage(alice.did, acceptedAudience.recordsWrite.message, {
          dataStream: DataStream.fromBytes(acceptedAudience.dataBytes),
        });
        expect(acceptedAudienceReply.status.code).toBe(202);

        const rejectedDelivery = await createDeliveryControlWrite({
          author             : bob,
          keyId              : acceptedAudience.keyId,
          module             : moduleDefinition.module,
          recipient          : carol.did,
          recipientAuthority : EncryptionControlDeliveryRecipientAuthority.RoleHolder,
          rolePath           : 'member',
          roleRuleSet        : memberRuleSet,
        });
        await rejectedDelivery.recordsWrite.signAsOwnerDelegate(
          Jws.createSigner(ownerDelegate),
          unrelatedOwnerGrant.dataEncodedMessage,
        );
        const rejectedDeliveryReply = await dwn.processMessage(alice.did, rejectedDelivery.recordsWrite.message, {
          dataStream: DataStream.fromBytes(rejectedDelivery.dataBytes),
        });
        expect(rejectedDeliveryReply.status.code).toBe(401);
        expect(rejectedDeliveryReply.status.detail).toContain(DwnErrorCode.EncryptionControlValidateAudienceWriterUnauthorized);

        const acceptedDelivery = await createDeliveryControlWrite({
          author             : bob,
          keyId              : acceptedAudience.keyId,
          module             : moduleDefinition.module,
          recipient          : carol.did,
          recipientAuthority : EncryptionControlDeliveryRecipientAuthority.RoleHolder,
          rolePath           : 'member',
          roleRuleSet        : memberRuleSet,
        });
        await acceptedDelivery.recordsWrite.signAsOwnerDelegate(
          Jws.createSigner(ownerDelegate),
          coveringOwnerGrant.dataEncodedMessage,
        );
        const acceptedDeliveryReply = await dwn.processMessage(alice.did, acceptedDelivery.recordsWrite.message, {
          dataStream: DataStream.fromBytes(acceptedDelivery.dataBytes),
        });
        expect(acceptedDeliveryReply.status.code).toBe(202);

        // When both authorDelegatedGrant and ownerDelegatedGrant are present, both must cover the role path.
        const bobDelegate = await TestDataGenerator.generateDidKeyPersona();
        const unrelatedAuthorGrant = await TestDataGenerator.generateGrantCreate({
          author    : bob,
          grantedTo : bobDelegate,
          delegated : true,
          scope     : {
            interface  : DwnInterfaceName.Records,
            method     : DwnMethodName.Write,
            module     : moduleDefinition.module,
            modulePath : 'other',
          },
        });
        const coveringAuthorGrant = await TestDataGenerator.generateGrantCreate({
          author    : bob,
          grantedTo : bobDelegate,
          delegated : true,
          scope     : {
            interface  : DwnInterfaceName.Records,
            method     : DwnMethodName.Write,
            module     : moduleDefinition.module,
            modulePath : 'member',
          },
        });

        const narrowAuthorCoveringOwner = await createAudienceControlWrite({
          author         : bob,
          delegatedGrant : unrelatedAuthorGrant.dataEncodedMessage,
          module         : moduleDefinition.module,
          rolePath       : 'member',
          roleRuleSet    : memberRuleSet,
          signer         : bobDelegate,
        });
        await narrowAuthorCoveringOwner.recordsWrite.signAsOwnerDelegate(
          Jws.createSigner(ownerDelegate),
          coveringOwnerGrant.dataEncodedMessage,
        );
        const narrowAuthorReply = await dwn.processMessage(alice.did, narrowAuthorCoveringOwner.recordsWrite.message, {
          dataStream: DataStream.fromBytes(narrowAuthorCoveringOwner.dataBytes),
        });
        expect(narrowAuthorReply.status.code).toBe(401);
        expect(narrowAuthorReply.status.detail).toContain(DwnErrorCode.EncryptionControlValidateAudienceWriterUnauthorized);

        const coveringAuthorNarrowOwner = await createAudienceControlWrite({
          author         : bob,
          delegatedGrant : coveringAuthorGrant.dataEncodedMessage,
          module         : moduleDefinition.module,
          rolePath       : 'member',
          roleRuleSet    : memberRuleSet,
          signer         : bobDelegate,
        });
        await coveringAuthorNarrowOwner.recordsWrite.signAsOwnerDelegate(
          Jws.createSigner(ownerDelegate),
          unrelatedOwnerGrant.dataEncodedMessage,
        );
        const narrowOwnerReply = await dwn.processMessage(alice.did, coveringAuthorNarrowOwner.recordsWrite.message, {
          dataStream: DataStream.fromBytes(coveringAuthorNarrowOwner.dataBytes),
        });
        expect(narrowOwnerReply.status.code).toBe(401);
        expect(narrowOwnerReply.status.detail).toContain(DwnErrorCode.EncryptionControlValidateAudienceWriterUnauthorized);

        const bothCovering = await createAudienceControlWrite({
          author         : bob,
          delegatedGrant : coveringAuthorGrant.dataEncodedMessage,
          module         : moduleDefinition.module,
          rolePath       : 'member',
          roleRuleSet    : memberRuleSet,
          signer         : bobDelegate,
        });
        await bothCovering.recordsWrite.signAsOwnerDelegate(
          Jws.createSigner(ownerDelegate),
          coveringOwnerGrant.dataEncodedMessage,
        );
        const bothCoveringReply = await dwn.processMessage(alice.did, bothCovering.recordsWrite.message, {
          dataStream: DataStream.fromBytes(bothCovering.dataBytes),
        });
        expect(bothCoveringReply.status.code).toBe(202);
      });

      it('should enforce publication conditions on delegated audience control writes', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        const bob = await TestDataGenerator.generateDidKeyPersona();

        const moduleDefinition: ModuleDefinition = {
          module    : 'http://encryption-control-delegated-publication-condition.xyz',
          published : false,
          types     : {
            member: { schema: 'http://member-schema', dataFormats: ['application/json'] },
          },
          structure: {
            member: { $role: true },
          },
        };
        const encryptedModuleDefinition = await installEncryptedModule(alice, moduleDefinition);
        const roleRuleSet = encryptedModuleDefinition.structure.member as ModuleRuleSet;
        const grant = await TestDataGenerator.generateGrantCreate({
          author    : alice,
          grantedTo : bob,
          delegated : true,
          scope     : {
            interface  : DwnInterfaceName.Records,
            method     : DwnMethodName.Write,
            module     : moduleDefinition.module,
            modulePath : 'member',
          },
          conditions: {
            publication: PermissionConditionPublication.Required,
          },
        });
        expect((await dwn.processMessage(alice.did, grant.message, { dataStream: grant.dataStream })).status.code).toBe(202);

        const audience = await createAudienceControlWrite({
          author         : alice,
          delegatedGrant : grant.dataEncodedMessage,
          module         : moduleDefinition.module,
          published      : false,
          rolePath       : 'member',
          roleRuleSet,
          signer         : bob,
        });
        const reply = await dwn.processMessage(alice.did, audience.recordsWrite.message, { dataStream: DataStream.fromBytes(audience.dataBytes) });

        expect(reply.status.code).toBe(401);
        expect(reply.status.detail).toContain(DwnErrorCode.RecordsGrantAuthorizationConditionPublicationRequired);
      });

      it('should reject malformed audience control records with typed validation errors', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        const bob = await TestDataGenerator.generateDidKeyPersona();

        const moduleDefinition: ModuleDefinition = {
          module    : 'http://encryption-control-audience-malformed-payload.xyz',
          published : false,
          types     : {
            chat   : { schema: 'http://chat-schema', dataFormats: ['application/json'] },
            member : { schema: 'http://member-schema', dataFormats: ['application/json'] },
          },
          structure: {
            chat: {
              member: { $role: true },
            },
            member: { $role: true },
          },
        };
        const encryptedModuleDefinition = await installEncryptedModule(alice, moduleDefinition);
        const rootRoleRuleSet = encryptedModuleDefinition.structure.member as ModuleRuleSet;
        const nestedRoleRuleSet = (encryptedModuleDefinition.structure.chat as ModuleRuleSet).member as ModuleRuleSet;

        const payloadMismatch = await createAudienceControlWrite({
          author           : alice,
          payloadOverrides : { rolePath: 'other' },
          module           : moduleDefinition.module,
          rolePath         : 'member',
          roleRuleSet      : rootRoleRuleSet,
        });
        const payloadMismatchReply = await dwn.processMessage(
          alice.did,
          payloadMismatch.recordsWrite.message,
          { dataStream: DataStream.fromBytes(payloadMismatch.dataBytes) }
        );
        expect(payloadMismatchReply.status.code).toBe(400);
        expect(payloadMismatchReply.status.detail).toContain(DwnErrorCode.EncryptionControlValidateAudienceTagsMismatch);

        const keyMismatch = await createAudienceControlWrite({
          author           : alice,
          payloadOverrides : { publicKeyJwk: bob.encryptionKeyPair.publicJwk },
          module           : moduleDefinition.module,
          rolePath         : 'member',
          roleRuleSet      : rootRoleRuleSet,
        });
        const keyMismatchReply = await dwn.processMessage(
          alice.did,
          keyMismatch.recordsWrite.message,
          { dataStream: DataStream.fromBytes(keyMismatch.dataBytes) }
        );
        expect(keyMismatchReply.status.code).toBe(400);
        expect(keyMismatchReply.status.detail).toContain(DwnErrorCode.EncryptionControlValidateAudienceKeyIdMismatch);

        const rootWithContext = await createAudienceControlWrite({
          author      : alice,
          contextId   : 'root-context',
          module      : moduleDefinition.module,
          rolePath    : 'member',
          roleRuleSet : rootRoleRuleSet,
        });
        const rootWithContextReply = await dwn.processMessage(
          alice.did,
          rootWithContext.recordsWrite.message,
          { dataStream: DataStream.fromBytes(rootWithContext.dataBytes) }
        );
        expect(rootWithContextReply.status.code).toBe(400);
        expect(rootWithContextReply.status.detail).toContain(DwnErrorCode.EncryptionControlValidateAudienceContextIdInvalid);

        const nestedWithoutContext = await createAudienceControlWrite({
          author      : alice,
          module      : moduleDefinition.module,
          rolePath    : 'chat/member',
          roleRuleSet : nestedRoleRuleSet,
        });
        const nestedWithoutContextReply = await dwn.processMessage(
          alice.did,
          nestedWithoutContext.recordsWrite.message,
          { dataStream: DataStream.fromBytes(nestedWithoutContext.dataBytes) }
        );
        expect(nestedWithoutContextReply.status.code).toBe(400);
        expect(nestedWithoutContextReply.status.detail).toContain(DwnErrorCode.EncryptionControlValidateAudienceContextIdInvalid);

        const moduleTagMismatch = await createAudienceControlWrite({
          author      : alice,
          module      : moduleDefinition.module,
          rolePath    : 'member',
          roleRuleSet : rootRoleRuleSet,
          tags        : { module: 'http://mismatched-control-tag.xyz' },
        });
        const moduleTagMismatchReply = await dwn.processMessage(
          alice.did,
          moduleTagMismatch.recordsWrite.message,
          { dataStream: DataStream.fromBytes(moduleTagMismatch.dataBytes) }
        );
        expect(moduleTagMismatchReply.status.code).toBe(400);
        expect(moduleTagMismatchReply.status.detail).toContain(DwnErrorCode.EncryptionControlValidateAudienceTagsMismatch);
      });

      it('should reject audience control records for role paths without key agreement material', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();

        const moduleDefinition: ModuleDefinition = {
          module    : 'http://encryption-control-role-without-keyagreement.xyz',
          published : false,
          types     : {
            member: { schema: 'http://member-schema', dataFormats: ['application/json'] },
          },
          structure: {
            member: { $role: true },
          },
        };
        const moduleConfig = await TestDataGenerator.generateModulesConfigure({
          author: alice,
          moduleDefinition,
        });
        expect((await dwn.processMessage(alice.did, moduleConfig.message)).status.code).toBe(202);

        const audience = await createAudienceControlWrite({
          author      : alice,
          module      : moduleDefinition.module,
          rolePath    : 'member',
          roleRuleSet : moduleDefinition.structure.member as ModuleRuleSet,
          sealKeyId   : await Encryption.getKeyId(alice.encryptionKeyPair.publicJwk),
        });
        const reply = await dwn.processMessage(
          alice.did,
          audience.recordsWrite.message,
          { dataStream: DataStream.fromBytes(audience.dataBytes) }
        );

        expect(reply.status.code).toBe(400);
        expect(reply.status.detail).toContain(DwnErrorCode.EncryptionControlValidateAudienceRolePathInvalid);
      });

      it('should reject oversized inline audience control records', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();

        const moduleDefinition: ModuleDefinition = {
          module    : 'http://encryption-control-oversized-audience.xyz',
          published : false,
          types     : {
            member: { schema: 'http://member-schema', dataFormats: ['application/json'] },
          },
          structure: {
            member: { $role: true },
          },
        };
        const encryptedModuleDefinition = await installEncryptedModule(alice, moduleDefinition);
        const roleRuleSet = encryptedModuleDefinition.structure.member as ModuleRuleSet;
        const audience = await createAudienceControlWrite({
          author           : alice,
          payloadOverrides : { filler: 'x'.repeat(DwnConstant.maxDataSizeAllowedToBeEncoded) },
          module           : moduleDefinition.module,
          rolePath         : 'member',
          roleRuleSet,
        });

        const reply = await dwn.processMessage(alice.did, audience.recordsWrite.message, { dataStream: DataStream.fromBytes(audience.dataBytes) });

        expect(reply.status.code).toBe(400);
        expect(reply.status.detail).toContain(DwnErrorCode.EncryptionControlValidateUnexpectedRecord);
      });

      it('should accept delivery control records for role holders', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        const bob = await TestDataGenerator.generateDidKeyPersona();

        const moduleDefinition: ModuleDefinition = {
          module    : 'http://encryption-control-delivery-authorities.xyz',
          published : false,
          types     : {
            member: { schema: 'http://member-schema', dataFormats: ['application/json'] },
          },
          structure: {
            member: {
              $role: true,
            },
          },
        };
        const encryptedModuleDefinition = await installEncryptedModule(alice, moduleDefinition);
        const memberRuleSet = encryptedModuleDefinition.structure.member as ModuleRuleSet;
        const audience = await createAudienceControlWrite({
          author      : alice,
          module      : moduleDefinition.module,
          rolePath    : 'member',
          roleRuleSet : memberRuleSet,
        });
        expect(
          (await dwn.processMessage(alice.did, audience.recordsWrite.message, { dataStream: DataStream.fromBytes(audience.dataBytes) })).status.code
        ).toBe(202);

        const memberRole = await TestDataGenerator.generateRecordsWrite({
          author     : alice,
          data       : Encoder.stringToBytes('bob is a member'),
          dataFormat : 'application/json',
          module     : moduleDefinition.module,
          modulePath : 'member',
          recipient  : bob.did,
          schema     : 'http://member-schema',
        });
        expect((await dwn.processMessage(alice.did, memberRole.message, { dataStream: memberRole.dataStream })).status.code).toBe(202);

        const roleHolderDelivery = await createDeliveryControlWrite({
          author             : alice,
          keyId              : audience.keyId,
          module             : moduleDefinition.module,
          recipient          : bob.did,
          recipientAuthority : EncryptionControlDeliveryRecipientAuthority.RoleHolder,
          rolePath           : 'member',
          roleRuleSet        : memberRuleSet,
        });
        expect(
          (await dwn.processMessage(alice.did, roleHolderDelivery.recordsWrite.message, {
            dataStream: DataStream.fromBytes(roleHolderDelivery.dataBytes),
          })).status.code
        ).toBe(202);
      });

      it('should reject malformed delivery control records with typed validation errors', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        const bob = await TestDataGenerator.generateDidKeyPersona();

        const moduleDefinition: ModuleDefinition = {
          module    : 'http://encryption-control-delivery-malformed.xyz',
          published : false,
          types     : {
            member: { schema: 'http://member-schema', dataFormats: ['application/json'] },
          },
          structure: {
            member: { $role: true },
          },
        };
        const encryptedModuleDefinition = await installEncryptedModule(alice, moduleDefinition);
        const memberRuleSet = encryptedModuleDefinition.structure.member as ModuleRuleSet;
        const audience = await createAudienceControlWrite({
          author      : alice,
          module      : moduleDefinition.module,
          rolePath    : 'member',
          roleRuleSet : memberRuleSet,
        });
        expect(
          (await dwn.processMessage(alice.did, audience.recordsWrite.message, { dataStream: DataStream.fromBytes(audience.dataBytes) })).status.code
        ).toBe(202);

        const unencryptedData = Encoder.objectToBytes({ module: moduleDefinition.module });
        const unencryptedDelivery = await RecordsWrite.create({
          data       : unencryptedData,
          dataFormat : 'application/json',
          module     : moduleDefinition.module,
          modulePath : ENCRYPTION_CONTROL_DELIVERY_PATH,
          recipient  : bob.did,
          schema     : 'https://identity.foundation/dwn/json-schemas/encryption/delivery.json',
          signer     : Jws.createSigner(alice),
          tags       : {
            module             : moduleDefinition.module,
            rolePath           : 'member',
            contextId          : '',
            keyId              : audience.keyId,
            recipientAuthority : EncryptionControlDeliveryRecipientAuthority.RoleHolder,
          },
        });
        const unencryptedReply = await dwn.processMessage(
          alice.did,
          unencryptedDelivery.message,
          { dataStream: DataStream.fromBytes(unencryptedData) }
        );
        expect(unencryptedReply.status.code).toBe(400);
        expect(unencryptedReply.status.detail).toContain(DwnErrorCode.EncryptionControlValidateUnexpectedRecord);

        const noRecipientData = Encoder.objectToBytes({ module: moduleDefinition.module });
        const noRecipientDelivery = await RecordsWrite.create({
          data            : noRecipientData,
          dataFormat      : 'application/json',
          encryptionInput : {
            initializationVector : TestDataGenerator.randomBytes(16),
            key                  : TestDataGenerator.randomBytes(32),
            keyEncryptionInputs  : [{
              algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
              keyId            : await Encryption.getKeyId(memberRuleSet.$keyAgreement!.publicKeyJwk),
              publicKey        : memberRuleSet.$keyAgreement!.publicKeyJwk,
              derivationScheme : KeyDerivationScheme.ModulePath,
            }],
          },
          module     : moduleDefinition.module,
          modulePath : ENCRYPTION_CONTROL_DELIVERY_PATH,
          schema     : 'https://identity.foundation/dwn/json-schemas/encryption/delivery.json',
          signer     : Jws.createSigner(alice),
          tags       : {
            module             : moduleDefinition.module,
            rolePath           : 'member',
            contextId          : '',
            keyId              : audience.keyId,
            recipientAuthority : EncryptionControlDeliveryRecipientAuthority.RoleHolder,
          },
        });
        const noRecipientReply = await dwn.processMessage(
          alice.did,
          noRecipientDelivery.message,
          { dataStream: DataStream.fromBytes(noRecipientData) }
        );
        expect(noRecipientReply.status.code).toBe(400);
        expect(noRecipientReply.status.detail).toContain(DwnErrorCode.EncryptionControlValidateDeliveryRecipientMissing);

        const invalidAuthorityDelivery = await createDeliveryControlWrite({
          author             : alice,
          keyId              : audience.keyId,
          module             : moduleDefinition.module,
          recipient          : bob.did,
          recipientAuthority : 'unknown',
          rolePath           : 'member',
          roleRuleSet        : memberRuleSet,
        });
        const invalidAuthorityReply = await dwn.processMessage(
          alice.did,
          invalidAuthorityDelivery.recordsWrite.message,
          { dataStream: DataStream.fromBytes(invalidAuthorityDelivery.dataBytes) }
        );
        expect(invalidAuthorityReply.status.code).toBe(400);
        expect(invalidAuthorityReply.status.detail).toContain(DwnErrorCode.EncryptionControlValidateDeliveryRecipientAuthorityInvalid);

        const unauthorizedRoleHolderDelivery = await createDeliveryControlWrite({
          author             : alice,
          keyId              : audience.keyId,
          module             : moduleDefinition.module,
          recipient          : bob.did,
          recipientAuthority : EncryptionControlDeliveryRecipientAuthority.RoleHolder,
          rolePath           : 'member',
          roleRuleSet        : memberRuleSet,
        });
        const unauthorizedRoleHolderReply = await dwn.processMessage(
          alice.did,
          unauthorizedRoleHolderDelivery.recordsWrite.message,
          { dataStream: DataStream.fromBytes(unauthorizedRoleHolderDelivery.dataBytes) }
        );
        expect(unauthorizedRoleHolderReply.status.code).toBe(400);
        expect(unauthorizedRoleHolderReply.status.detail).toContain(DwnErrorCode.EncryptionControlValidateDeliveryRecipientRoleRecordMissing);

      });

      it('should reject squash and parentId on encryption control records without disturbing existing control records', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        const bob = await TestDataGenerator.generateDidKeyPersona();

        const moduleDefinition: ModuleDefinition = {
          module    : 'http://encryption-control-squash-parent-rejected.xyz',
          published : false,
          types     : {
            room   : { schema: 'http://room-schema', dataFormats: ['application/json'] },
            member : { schema: 'http://member-schema', dataFormats: ['application/json'] },
          },
          structure: {
            room: {
              member: { $role: true },
            },
          },
        };
        const encryptedModuleDefinition = await installEncryptedModule(alice, moduleDefinition);
        const memberRuleSet = (encryptedModuleDefinition.structure.room as ModuleRuleSet).member as ModuleRuleSet;

        const room = await TestDataGenerator.generateRecordsWrite({
          author     : alice,
          data       : Encoder.stringToBytes('{"name":"general"}'),
          dataFormat : 'application/json',
          module     : moduleDefinition.module,
          modulePath : 'room',
          schema     : 'http://room-schema',
        });
        expect((await dwn.processMessage(alice.did, room.message, { dataStream: room.dataStream })).status.code).toBe(202);

        const existingAudience = await createAudienceControlWrite({
          author      : alice,
          contextId   : room.message.contextId,
          module      : moduleDefinition.module,
          rolePath    : 'room/member',
          roleRuleSet : memberRuleSet,
        });
        expect((await dwn.processMessage(
          alice.did,
          existingAudience.recordsWrite.message,
          { dataStream: DataStream.fromBytes(existingAudience.dataBytes) },
        )).status.code).toBe(202);

        const memberRole = await TestDataGenerator.generateRecordsWrite({
          author          : alice,
          data            : Encoder.stringToBytes('{"role":"member"}'),
          dataFormat      : 'application/json',
          module          : moduleDefinition.module,
          modulePath      : 'room/member',
          parentContextId : room.message.contextId,
          recipient       : bob.did,
          schema          : 'http://member-schema',
        });
        expect((await dwn.processMessage(alice.did, memberRole.message, { dataStream: memberRole.dataStream })).status.code).toBe(202);

        const existingDelivery = await createDeliveryControlWrite({
          author             : alice,
          contextId          : room.message.contextId,
          keyId              : existingAudience.keyId,
          module             : moduleDefinition.module,
          recipient          : bob.did,
          recipientAuthority : EncryptionControlDeliveryRecipientAuthority.RoleHolder,
          rolePath           : 'room/member',
          roleRuleSet        : memberRuleSet,
        });
        expect((await dwn.processMessage(
          alice.did,
          existingDelivery.recordsWrite.message,
          { dataStream: DataStream.fromBytes(existingDelivery.dataBytes) },
        )).status.code).toBe(202);

        const squashAudience = await createAudienceControlWrite({
          author      : alice,
          contextId   : room.message.contextId,
          module      : moduleDefinition.module,
          rolePath    : 'room/member',
          roleRuleSet : memberRuleSet,
          squash      : true,
        });
        const squashAudienceReply = await dwn.processMessage(
          alice.did,
          squashAudience.recordsWrite.message,
          { dataStream: DataStream.fromBytes(squashAudience.dataBytes) },
        );
        expect(squashAudienceReply.status.code).toBe(400);
        expect(squashAudienceReply.status.detail).toContain(DwnErrorCode.EncryptionControlValidateUnexpectedRecord);

        const parentedAudience = await createAudienceControlWrite({
          author          : alice,
          contextId       : room.message.contextId,
          module          : moduleDefinition.module,
          parentContextId : room.message.contextId,
          rolePath        : 'room/member',
          roleRuleSet     : memberRuleSet,
        });
        const parentedAudienceReply = await dwn.processMessage(
          alice.did,
          parentedAudience.recordsWrite.message,
          { dataStream: DataStream.fromBytes(parentedAudience.dataBytes) },
        );
        expect(parentedAudienceReply.status.code).toBe(400);
        expect(parentedAudienceReply.status.detail).toContain(DwnErrorCode.EncryptionControlValidateUnexpectedRecord);

        const squashDelivery = await createDeliveryControlWrite({
          author             : alice,
          contextId          : room.message.contextId,
          keyId              : existingAudience.keyId,
          module             : moduleDefinition.module,
          recipient          : bob.did,
          recipientAuthority : EncryptionControlDeliveryRecipientAuthority.RoleHolder,
          rolePath           : 'room/member',
          roleRuleSet        : memberRuleSet,
          squash             : true,
        });
        const squashDeliveryReply = await dwn.processMessage(
          alice.did,
          squashDelivery.recordsWrite.message,
          { dataStream: DataStream.fromBytes(squashDelivery.dataBytes) },
        );
        expect(squashDeliveryReply.status.code).toBe(400);
        expect(squashDeliveryReply.status.detail).toContain(DwnErrorCode.EncryptionControlValidateUnexpectedRecord);

        const parentedDelivery = await createDeliveryControlWrite({
          author             : alice,
          contextId          : room.message.contextId,
          keyId              : existingAudience.keyId,
          module             : moduleDefinition.module,
          parentContextId    : room.message.contextId,
          recipient          : bob.did,
          recipientAuthority : EncryptionControlDeliveryRecipientAuthority.RoleHolder,
          rolePath           : 'room/member',
          roleRuleSet        : memberRuleSet,
        });
        const parentedDeliveryReply = await dwn.processMessage(
          alice.did,
          parentedDelivery.recordsWrite.message,
          { dataStream: DataStream.fromBytes(parentedDelivery.dataBytes) },
        );
        expect(parentedDeliveryReply.status.code).toBe(400);
        expect(parentedDeliveryReply.status.detail).toContain(DwnErrorCode.EncryptionControlValidateUnexpectedRecord);

        // Existing audience and delivery records must remain intact.
        const audienceQuery = await RecordsQuery.create({
          filter : { module: moduleDefinition.module, modulePath: ENCRYPTION_CONTROL_AUDIENCE_PATH },
          signer : Jws.createSigner(alice),
        });
        const audienceQueryReply = await dwn.processMessage(alice.did, audienceQuery.message);
        expect(audienceQueryReply.status.code).toBe(200);
        expect(audienceQueryReply.entries?.map((entry): string => entry.recordId)).toEqual([
          existingAudience.recordsWrite.message.recordId,
        ]);

        const deliveryQuery = await RecordsQuery.create({
          filter : { module: moduleDefinition.module, modulePath: ENCRYPTION_CONTROL_DELIVERY_PATH },
          signer : Jws.createSigner(alice),
        });
        const deliveryQueryReply = await dwn.processMessage(alice.did, deliveryQuery.message);
        expect(deliveryQueryReply.status.code).toBe(200);
        expect(deliveryQueryReply.entries?.map((entry): string => entry.recordId)).toEqual([
          existingDelivery.recordsWrite.message.recordId,
        ]);
      });

      it('should validate the full physical parent chain for nested and cross-module $ref role control writes', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        const bob = await TestDataGenerator.generateDidKeyPersona();

        // 1. Local 2-parent chain: org -> project -> member (plus sibling org/archive)
        const localModule: ModuleDefinition = {
          module    : 'http://encryption-control-nested-chain.xyz',
          published : false,
          types     : {
            org     : { schema: 'http://org-schema', dataFormats: ['application/json'] },
            project : { schema: 'http://project-schema', dataFormats: ['application/json'] },
            archive : { schema: 'http://archive-schema', dataFormats: ['application/json'] },
            member  : { schema: 'http://member-schema', dataFormats: ['application/json'] },
          },
          structure: {
            org: {
              project: {
                member: {
                  $role    : true,
                  $actions : [{ who: 'recipient', of: 'org', can: ['create'] }],
                },
              },
              archive: {},
            },
          },
        };
        const encryptedLocal = await installEncryptedModule(alice, localModule);
        const memberRuleSet = ((encryptedLocal.structure.org as ModuleRuleSet).project as ModuleRuleSet).member as ModuleRuleSet;

        const orgA = await TestDataGenerator.generateRecordsWrite({
          author     : alice,
          data       : Encoder.stringToBytes('{}'),
          dataFormat : 'application/json',
          module     : localModule.module,
          modulePath : 'org',
          recipient  : bob.did,
          schema     : 'http://org-schema',
        });
        expect((await dwn.processMessage(alice.did, orgA.message, { dataStream: orgA.dataStream })).status.code).toBe(202);

        const orgB = await TestDataGenerator.generateRecordsWrite({
          author     : alice,
          data       : Encoder.stringToBytes('{}'),
          dataFormat : 'application/json',
          module     : localModule.module,
          modulePath : 'org',
          schema     : 'http://org-schema',
        });
        expect((await dwn.processMessage(alice.did, orgB.message, { dataStream: orgB.dataStream })).status.code).toBe(202);

        const projectInOrgA = await TestDataGenerator.generateRecordsWrite({
          author          : alice,
          data            : Encoder.stringToBytes('{}'),
          dataFormat      : 'application/json',
          module          : localModule.module,
          modulePath      : 'org/project',
          parentContextId : orgA.message.contextId,
          schema          : 'http://project-schema',
        });
        expect((await dwn.processMessage(alice.did, projectInOrgA.message, { dataStream: projectInOrgA.dataStream })).status.code).toBe(202);

        const archiveInOrgA = await TestDataGenerator.generateRecordsWrite({
          author          : alice,
          data            : Encoder.stringToBytes('{}'),
          dataFormat      : 'application/json',
          module          : localModule.module,
          modulePath      : 'org/archive',
          parentContextId : orgA.message.contextId,
          schema          : 'http://archive-schema',
        });
        expect((await dwn.processMessage(alice.did, archiveInOrgA.message, { dataStream: archiveInOrgA.dataStream })).status.code).toBe(202);

        // Wrong prefix with a real 2-level leaf must be rejected.
        const wrongPrefixAudience = await createAudienceControlWrite({
          author      : bob,
          contextId   : `${orgB.message.recordId}/${projectInOrgA.message.recordId}`,
          module      : localModule.module,
          rolePath    : 'org/project/member',
          roleRuleSet : memberRuleSet,
        });
        const wrongPrefixReply = await dwn.processMessage(
          alice.did,
          wrongPrefixAudience.recordsWrite.message,
          { dataStream: DataStream.fromBytes(wrongPrefixAudience.dataBytes) },
        );
        expect(wrongPrefixReply.status.code).toBe(401);
        expect(wrongPrefixReply.status.detail).toContain(DwnErrorCode.EncryptionControlValidateAudienceWriterUnauthorized);

        // Matching depth + contextId but wrong ancestor modulePath must be rejected.
        const wrongPathAudience = await createAudienceControlWrite({
          author      : bob,
          contextId   : archiveInOrgA.message.contextId,
          module      : localModule.module,
          rolePath    : 'org/project/member',
          roleRuleSet : memberRuleSet,
        });
        const wrongPathReply = await dwn.processMessage(
          alice.did,
          wrongPathAudience.recordsWrite.message,
          { dataStream: DataStream.fromBytes(wrongPathAudience.dataBytes) },
        );
        expect(wrongPathReply.status.code).toBe(401);
        expect(wrongPathReply.status.detail).toContain(DwnErrorCode.EncryptionControlValidateAudienceWriterUnauthorized);

        // Genuine 2-parent chain passes.
        const validLocalAudience = await createAudienceControlWrite({
          author      : bob,
          contextId   : projectInOrgA.message.contextId,
          module      : localModule.module,
          rolePath    : 'org/project/member',
          roleRuleSet : memberRuleSet,
        });
        expect((await dwn.processMessage(
          alice.did,
          validLocalAudience.recordsWrite.message,
          { dataStream: DataStream.fromBytes(validLocalAudience.dataBytes) },
        )).status.code).toBe(202);

        // 2. Cross-module $ref chain: base:workspace/board -> extension:board/moderator
        const baseModule: ModuleDefinition = {
          module    : 'http://encryption-control-ref-base.xyz',
          published : false,
          types     : {
            workspace : { schema: 'http://workspace-schema', dataFormats: ['application/json'] },
            board     : { schema: 'http://board-schema', dataFormats: ['application/json'] },
          },
          structure: {
            workspace: {
              board: {},
            },
          },
        };
        const extensionModule: ModuleDefinition = {
          module    : 'http://encryption-control-ref-extension.xyz',
          published : false,
          uses      : { base: baseModule.module },
          types     : {
            moderator: { schema: 'http://moderator-schema', dataFormats: ['application/json'] },
          },
          structure: {
            board: {
              $ref      : 'base:workspace/board',
              moderator : {
                $role    : true,
                $actions : [{ who: 'recipient', of: 'board', can: ['create'] }],
              },
            },
          },
        };
        await installEncryptedModule(alice, baseModule);
        const encryptedExtension = await installEncryptedModule(alice, extensionModule);
        const moderatorRuleSet = (encryptedExtension.structure.board as ModuleRuleSet).moderator as ModuleRuleSet;

        const workspaceA = await TestDataGenerator.generateRecordsWrite({
          author     : alice,
          data       : Encoder.stringToBytes('{}'),
          dataFormat : 'application/json',
          module     : baseModule.module,
          modulePath : 'workspace',
          schema     : 'http://workspace-schema',
        });
        expect((await dwn.processMessage(alice.did, workspaceA.message, { dataStream: workspaceA.dataStream })).status.code).toBe(202);

        const workspaceB = await TestDataGenerator.generateRecordsWrite({
          author     : alice,
          data       : Encoder.stringToBytes('{}'),
          dataFormat : 'application/json',
          module     : baseModule.module,
          modulePath : 'workspace',
          schema     : 'http://workspace-schema',
        });
        expect((await dwn.processMessage(alice.did, workspaceB.message, { dataStream: workspaceB.dataStream })).status.code).toBe(202);

        const boardInWorkspaceA = await TestDataGenerator.generateRecordsWrite({
          author          : alice,
          data            : Encoder.stringToBytes('{}'),
          dataFormat      : 'application/json',
          module          : baseModule.module,
          modulePath      : 'workspace/board',
          parentContextId : workspaceA.message.contextId,
          recipient       : bob.did,
          schema          : 'http://board-schema',
        });
        expect((await dwn.processMessage(
          alice.did, boardInWorkspaceA.message, { dataStream: boardInWorkspaceA.dataStream }
        )).status.code).toBe(202);

        // Genuine cross-module $ref ancestor chain passes.
        const validCrossModuleAudience = await createAudienceControlWrite({
          author      : bob,
          contextId   : boardInWorkspaceA.message.contextId,
          module      : extensionModule.module,
          rolePath    : 'board/moderator',
          roleRuleSet : moderatorRuleSet,
        });
        expect((await dwn.processMessage(
          alice.did,
          validCrossModuleAudience.recordsWrite.message,
          { dataStream: DataStream.fromBytes(validCrossModuleAudience.dataBytes) },
        )).status.code).toBe(202);

        // Cross-module $ref chain with forged prefix fails.
        const forgedCrossModuleAudience = await createAudienceControlWrite({
          author      : bob,
          contextId   : `${workspaceB.message.recordId}/${boardInWorkspaceA.message.recordId}`,
          module      : extensionModule.module,
          rolePath    : 'board/moderator',
          roleRuleSet : moderatorRuleSet,
        });
        const forgedCrossModuleReply = await dwn.processMessage(
          alice.did,
          forgedCrossModuleAudience.recordsWrite.message,
          { dataStream: DataStream.fromBytes(forgedCrossModuleAudience.dataBytes) },
        );
        expect(forgedCrossModuleReply.status.code).toBe(401);
        expect(forgedCrossModuleReply.status.detail).toContain(DwnErrorCode.EncryptionControlValidateAudienceWriterUnauthorized);
      });

      it('should allow actor-rule control writes after soft delete, reject after prune, and keep post-prune broad audience enumeration', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        const bob = await TestDataGenerator.generateDidKeyPersona();

        const moduleDefinition: ModuleDefinition = {
          module    : 'http://encryption-control-prune-vs-soft-delete.xyz',
          published : false,
          types     : {
            room   : { schema: 'http://room-schema', dataFormats: ['application/json'] },
            member : { schema: 'http://member-schema', dataFormats: ['application/json'] },
          },
          structure: {
            room: {
              member: {
                $role    : true,
                $actions : [{ who: 'recipient', of: 'room', can: ['create'] }],
              },
            },
          },
        };
        const encryptedModuleDefinition = await installEncryptedModule(alice, moduleDefinition);
        const memberRuleSet = (encryptedModuleDefinition.structure.room as ModuleRuleSet).member as ModuleRuleSet;

        const room = await TestDataGenerator.generateRecordsWrite({
          author     : alice,
          data       : Encoder.stringToBytes('{}'),
          dataFormat : 'application/json',
          module     : moduleDefinition.module,
          modulePath : 'room',
          recipient  : bob.did,
          schema     : 'http://room-schema',
        });
        expect((await dwn.processMessage(alice.did, room.message, { dataStream: room.dataStream })).status.code).toBe(202);

        // Before deletion: non-tenant room recipient can mint an audience record.
        const beforeDeleteTimestamp = Time.getCurrentTimestamp();
        const beforeDeleteAudience = await createAudienceControlWrite({
          author      : bob,
          contextId   : room.message.contextId,
          dateCreated : beforeDeleteTimestamp,
          module      : moduleDefinition.module,
          rolePath    : 'room/member',
          roleRuleSet : memberRuleSet,
        });
        expect((await dwn.processMessage(
          alice.did,
          beforeDeleteAudience.recordsWrite.message,
          { dataStream: DataStream.fromBytes(beforeDeleteAudience.dataBytes) },
        )).status.code).toBe(202);

        // Soft-delete room: ancestry is preserved, so actor-rule control writes still pass.
        await Time.minimalSleep();
        const softDelete = await RecordsDelete.create({
          recordId : room.message.recordId,
          prune    : false,
          signer   : Jws.createSigner(alice),
        });
        expect((await dwn.processMessage(alice.did, softDelete.message)).status.code).toBe(202);

        await Time.minimalSleep();
        const afterSoftDeleteAudience = await createAudienceControlWrite({
          author      : bob,
          contextId   : room.message.contextId,
          module      : moduleDefinition.module,
          rolePath    : 'room/member',
          roleRuleSet : memberRuleSet,
        });
        expect((await dwn.processMessage(
          alice.did,
          afterSoftDeleteAudience.recordsWrite.message,
          { dataStream: DataStream.fromBytes(afterSoftDeleteAudience.dataBytes) },
        )).status.code).toBe(202);

        // Prune room: actor-rule control writes are now rejected.
        await Time.minimalSleep();
        const pruneDelete = await RecordsDelete.create({
          recordId : room.message.recordId,
          prune    : true,
          signer   : Jws.createSigner(alice),
        });
        expect((await dwn.processMessage(alice.did, pruneDelete.message)).status.code).toBe(202);

        await Time.minimalSleep();
        const afterPruneAudience = await createAudienceControlWrite({
          author      : bob,
          contextId   : room.message.contextId,
          module      : moduleDefinition.module,
          rolePath    : 'room/member',
          roleRuleSet : memberRuleSet,
        });
        const afterPruneReply = await dwn.processMessage(
          alice.did,
          afterPruneAudience.recordsWrite.message,
          { dataStream: DataStream.fromBytes(afterPruneAudience.dataBytes) },
        );
        expect(afterPruneReply.status.code).toBe(401);
        expect(afterPruneReply.status.detail).toContain(DwnErrorCode.EncryptionControlValidateAudienceWriterUnauthorized);

        // Non-tenant broad signed query (no exact tuple tags, no recordId) must still enumerate
        // the existing audience after parent prune via canEnumerateAudience -> actor chain.
        const broadQuery = await RecordsQuery.create({
          filter : { module: moduleDefinition.module, modulePath: ENCRYPTION_CONTROL_AUDIENCE_PATH },
          signer : Jws.createSigner(bob),
        });
        const broadReply = await dwn.processMessage(alice.did, broadQuery.message);
        expect(broadReply.status.code).toBe(200);
        expect(broadReply.entries?.map((entry): string => entry.recordId)).toEqual([
          beforeDeleteAudience.recordsWrite.message.recordId,
        ]);
      });

      it('should not treat lookalike encryption control paths as reserved paths', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        await TestDataGenerator.installDefaultTestModule(dwn, alice);

        const { message, dataStream } = await TestDataGenerator.generateRecordsWrite({
          author     : alice,
          module     : defaultTestModuleDefinition.module,
          modulePath : '$encryptionx/audience',
        });

        const reply = await dwn.processMessage(alice.did, message, { dataStream });

        expect(reply.status.code).toBe(400);
        expect(reply.status.detail).toContain('SchemaValidatorFailure');
        expect(reply.status.detail).toContain('modulePath: must match pattern');
      });

      describe('grant key admission replies', () => {
        const grantedModule = 'https://example.com/grant-key-admission';

        async function createGrantKeyRecord(input: {
          encrypted?: boolean;
          grantor: Persona;
          grantee: Persona;
          grantId: string;
          messageTimestamp?: string;
          modulePath?: string;
        }): Promise<{ dataBytes: Uint8Array; recordsWrite: RecordsWrite }> {
          // Admission checks the named grant before validating the envelope, so the data can be opaque.
          const dataBytes = TestDataGenerator.randomBytes(32);
          const keyId = await Encryption.getKeyId(input.grantee.encryptionKeyPair.publicJwk);
          const tags: Record<string, string> = {
            grantId : input.grantId,
            keyId,
            module  : grantedModule,
          };
          if (input.modulePath !== undefined) {
            tags.modulePath = input.modulePath;
          }
          const isEncrypted = input.encrypted === true;
          const encryptionInput = isEncrypted ? {
            initializationVector : TestDataGenerator.randomBytes(16),
            key                  : TestDataGenerator.randomBytes(32),
            keyEncryptionInputs  : [{
              algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
              derivationScheme : KeyDerivationScheme.ModulePath,
              keyId,
              publicKey        : input.grantee.encryptionKeyPair.publicJwk,
            }],
          } : undefined;
          const schema = isEncrypted
            ? EncryptionModule.definition.types.grantKey.schema
            : EncryptionModule.definition.types.wrappedGrantKey.schema;
          const recordsWrite = await RecordsWrite.create({
            data             : dataBytes,
            dataFormat       : 'application/json',
            dateCreated      : input.messageTimestamp,
            encryptionInput,
            messageTimestamp : input.messageTimestamp,
            module           : EncryptionModule.uri,
            modulePath       : isEncrypted ? EncryptionModule.grantKeyPath : EncryptionModule.wrappedGrantKeyPath,
            recipient        : input.grantee.did,
            schema,
            signer           : Jws.createSigner(input.grantor),
            tags,
          });
          return { dataBytes, recordsWrite };
        }

        it('should reply 401 when a grant key names a grant the node does not hold, and replication should await the grant', async () => {
          const alice = await TestDataGenerator.generateDidKeyPersona();
          const bob = await TestDataGenerator.generateDidKeyPersona();
          // The grant is never stored on Alice's node, as when a grant key replicates before its grant.
          const grant = await PermissionsModule.createGrant({
            dateExpires : Time.createOffsetTimestamp({ seconds: 100 }),
            grantedTo   : bob.did,
            scope       : { interface: DwnInterfaceName.Records, method: DwnMethodName.Read, module: grantedModule },
            signer      : Jws.createSigner(alice),
          });
          const grantId = grant.recordsWrite.message.recordId;

          for (const encrypted of [false, true]) {
            const { dataBytes, recordsWrite } = await createGrantKeyRecord({ encrypted, grantor: alice, grantee: bob, grantId });

            const reply = await dwn.processMessage(alice.did, recordsWrite.message, { dataStream: DataStream.fromBytes(dataBytes) });
            expect(reply.status.code).toBe(401);
            expect(reply.status.detail).toContain(DwnErrorCode.GrantAuthorizationGrantMissing);

            const result = await dwn.applyReplicatedMessage(alice.did, recordsWrite.message, { dataStream: DataStream.fromBytes(dataBytes) });
            expect(result).toEqual({ kind: 'Incomplete', missing: [{ type: 'Grant', permissionGrantId: grantId }] });
          }
        });

        it('should reply 401 when a grant key names a not-yet-active, expired, or revoked grant', async () => {
          const alice = await TestDataGenerator.generateDidKeyPersona();
          const bob = await TestDataGenerator.generateDidKeyPersona();

          const dateGranted = Time.createOffsetTimestamp({ seconds: 10 });
          const dateExpires = Time.createOffsetTimestamp({ seconds: 20 });
          const grant = await PermissionsModule.createGrant({
            dateGranted,
            dateExpires,
            grantedTo : bob.did,
            scope     : { interface: DwnInterfaceName.Records, method: DwnMethodName.Read, module: grantedModule },
            signer    : Jws.createSigner(alice),
          });
          expect((await dwn.processMessage(
            alice.did,
            grant.recordsWrite.message,
            { dataStream: DataStream.fromBytes(grant.permissionGrantBytes) },
          )).status.code).toBe(202);
          const grantId = grant.recordsWrite.message.recordId;

          const notYetActive = await createGrantKeyRecord({
            encrypted        : true,
            grantor          : alice,
            grantee          : bob,
            grantId,
            messageTimestamp : Time.createOffsetTimestamp({ seconds: 5 }),
          });
          const notYetActiveReply = await dwn.processMessage(alice.did, notYetActive.recordsWrite.message, {
            dataStream: DataStream.fromBytes(notYetActive.dataBytes),
          });
          expect(notYetActiveReply.status.code).toBe(401);
          expect(notYetActiveReply.status.detail).toContain(DwnErrorCode.GrantAuthorizationGrantNotYetActive);

          const expired = await createGrantKeyRecord({
            grantor          : alice,
            grantee          : bob,
            grantId,
            messageTimestamp : dateExpires,
          });
          const expiredReply = await dwn.processMessage(alice.did, expired.recordsWrite.message, {
            dataStream: DataStream.fromBytes(expired.dataBytes),
          });
          expect(expiredReply.status.code).toBe(401);
          expect(expiredReply.status.detail).toContain(DwnErrorCode.GrantAuthorizationGrantExpired);

          const parsedGrant = PermissionGrant.parse(grant.dataEncodedMessage);
          const revocation = await PermissionsModule.createRevocation({
            grant  : parsedGrant,
            signer : Jws.createSigner(alice),
          });
          expect((await dwn.processMessage(
            alice.did,
            revocation.recordsWrite.message,
            { dataStream: DataStream.fromBytes(revocation.permissionRevocationBytes) },
          )).status.code).toBe(202);

          const revoked = await createGrantKeyRecord({
            encrypted        : true,
            grantor          : alice,
            grantee          : bob,
            grantId,
            messageTimestamp : Time.createOffsetTimestamp({ seconds: 15 }),
          });
          const revokedReply = await dwn.processMessage(alice.did, revoked.recordsWrite.message, {
            dataStream: DataStream.fromBytes(revoked.dataBytes),
          });
          expect(revokedReply.status.code).toBe(401);
          expect(revokedReply.status.detail).toContain(DwnErrorCode.GrantAuthorizationGrantRevoked);
        });

        it('should reply 400 when a grant key needs the definition of a module that is not installed, and replication should await the module', async () => {
          const alice = await TestDataGenerator.generateDidKeyPersona();
          const bob = await TestDataGenerator.generateDidKeyPersona();
          // A write grant only covers role-path keys, which takes the granted module's definition to decide.
          const grant = await TestDataGenerator.generateGrantCreate({
            author    : alice,
            grantedTo : bob,
            scope     : { interface: DwnInterfaceName.Records, method: DwnMethodName.Write, module: grantedModule },
          });
          expect((await dwn.processMessage(alice.did, grant.message, { dataStream: grant.dataStream })).status.code).toBe(202);
          const { dataBytes, recordsWrite } = await createGrantKeyRecord({
            grantor    : alice,
            grantee    : bob,
            grantId    : grant.message.recordId,
            modulePath : 'member',
          });

          const reply = await dwn.processMessage(alice.did, recordsWrite.message, { dataStream: DataStream.fromBytes(dataBytes) });
          expect(reply.status.code).toBe(400);
          expect(reply.status.detail).toContain(DwnErrorCode.ModuleAuthorizationModuleNotFound);

          const result = await dwn.applyReplicatedMessage(alice.did, recordsWrite.message, { dataStream: DataStream.fromBytes(dataBytes) });
          expect(result).toEqual({ kind: 'Incomplete', missing: [{ type: 'Module', module: grantedModule }] });
        });

        it('should classify a replicated grant revocation as Incomplete when its parent grant is stored only as ancestry', async () => {
          const alice = await TestDataGenerator.generateDidKeyPersona();
          const bob = await TestDataGenerator.generateDidKeyPersona();

          const grant = await PermissionsModule.createGrant({
            dateExpires : Time.createOffsetTimestamp({ seconds: 100 }),
            grantedTo   : bob.did,
            scope       : { interface: DwnInterfaceName.Records, method: DwnMethodName.Read, module: grantedModule },
            signer      : Jws.createSigner(alice),
          });
          const grantId = grant.recordsWrite.message.recordId;
          const parsedGrant = PermissionGrant.parse(grant.dataEncodedMessage);
          const revocation = await PermissionsModule.createRevocation({
            grant  : parsedGrant,
            signer : Jws.createSigner(alice),
          });

          // Retain only the dataless initial write of the parent grant so parentId ancestry exists while fetchGrant still misses.
          expect(await dwn.applyReplicatedMessage(alice.did, grant.recordsWrite.message))
            .toEqual(expect.objectContaining({ kind: 'Applied', ancestryOnly: true }));

          const incompleteResult = await dwn.applyReplicatedMessage(alice.did, revocation.recordsWrite.message, {
            dataStream: DataStream.fromBytes(revocation.permissionRevocationBytes),
          });
          expect(incompleteResult).toEqual({ kind: 'Incomplete', missing: [{ type: 'Grant', permissionGrantId: grantId }] });

          // Completing the grant payload lets the revocation apply cleanly on retry.
          expect(await dwn.applyReplicatedMessage(alice.did, grant.recordsWrite.message, {
            dataStream: DataStream.fromBytes(grant.permissionGrantBytes),
          })).toEqual(expect.objectContaining({ kind: 'Applied' }));

          expect(await dwn.applyReplicatedMessage(alice.did, revocation.recordsWrite.message, {
            dataStream: DataStream.fromBytes(revocation.permissionRevocationBytes),
          })).toEqual(expect.objectContaining({ kind: 'Applied' }));
        });

        it('should classify a replicated grant revocation authorized by a missing permissionGrantId against that authorizing grant', async () => {
          const alice = await TestDataGenerator.generateDidKeyPersona();
          const bob = await TestDataGenerator.generateDidKeyPersona();

          // Parent grant is already stored on Alice's DWN.
          const parentGrant = await PermissionsModule.createGrant({
            dateExpires : Time.createOffsetTimestamp({ seconds: 100 }),
            grantedTo   : bob.did,
            scope       : { interface: DwnInterfaceName.Records, method: DwnMethodName.Read, module: grantedModule },
            signer      : Jws.createSigner(alice),
          });
          expect((await dwn.processMessage(
            alice.did, parentGrant.recordsWrite.message, { dataStream: DataStream.fromBytes(parentGrant.permissionGrantBytes) }
          )).status.code).toBe(202);

          // Authorizing grant allowing Bob to write grant revocations is NOT yet stored on Alice's DWN.
          const authGrant = await PermissionsModule.createGrant({
            dateExpires : Time.createOffsetTimestamp({ seconds: 100 }),
            grantedTo   : bob.did,
            scope       : {
              interface  : DwnInterfaceName.Records,
              method     : DwnMethodName.Write,
              module     : PermissionsModule.uri,
              modulePath : PermissionsModule.revocationPath,
            },
            signer: Jws.createSigner(alice),
          });
          const authGrantId = authGrant.recordsWrite.message.recordId;

          const revocationBytes = Encoder.objectToBytes({});
          const revocationWrite = await RecordsWrite.create({
            data              : revocationBytes,
            dataFormat        : 'application/json',
            module            : PermissionsModule.uri,
            modulePath        : PermissionsModule.revocationPath,
            parentContextId   : parentGrant.recordsWrite.message.recordId,
            permissionGrantId : authGrantId,
            signer            : Jws.createSigner(bob),
            tags              : { module: grantedModule },
          });

          // Must report authGrantId as missing rather than looping on the already-materialized parentGrantId.
          const incompleteResult = await dwn.applyReplicatedMessage(alice.did, revocationWrite.message, {
            dataStream: DataStream.fromBytes(revocationBytes),
          });
          expect(incompleteResult).toEqual({ kind: 'Incomplete', missing: [{ type: 'Grant', permissionGrantId: authGrantId }] });

          expect(await dwn.applyReplicatedMessage(alice.did, authGrant.recordsWrite.message, {
            dataStream: DataStream.fromBytes(authGrant.permissionGrantBytes),
          })).toEqual(expect.objectContaining({ kind: 'Applied' }));

          expect(await dwn.applyReplicatedMessage(alice.did, revocationWrite.message, {
            dataStream: DataStream.fromBytes(revocationBytes),
          })).toEqual(expect.objectContaining({ kind: 'Applied' }));
        });
      });

      it('should only be able to overwrite existing record if new record has a later `messageTimestamp` value', async () => {
      // write a message into DB
        const author = await TestDataGenerator.generateDidKeyPersona();
        await TestDataGenerator.installDefaultTestModule(dwn, author);
        const data1 = new TextEncoder().encode('data1');
        const recordsWriteMessageData = await TestDataGenerator.generateRecordsWrite({ author, data: data1 });

        const tenant = author.did;
        const recordsWriteReply =
          await dwn.processMessage(tenant, recordsWriteMessageData.message, { dataStream: recordsWriteMessageData.dataStream });
        expect(recordsWriteReply.status.code).toBe(202);

        const recordId = recordsWriteMessageData.message.recordId;
        const recordsQueryMessageData = await TestDataGenerator.generateRecordsQuery({
          author,
          filter: { recordId }
        });

        // verify the message written can be queried
        const recordsQueryReply = await dwn.processMessage(tenant, recordsQueryMessageData.message);
        expect(recordsQueryReply.status.code).toBe(200);
        expect(recordsQueryReply.entries).toHaveLength(1);
        expect(recordsQueryReply.entries![0].encodedData).toBe(base64url.baseEncode(data1));

        // generate and write a new RecordsWrite to overwrite the existing record
        // a new RecordsWrite by default will have a later `messageTimestamp`
        const newDataBytes = Encoder.stringToBytes('new data');
        const newDataEncoded = Encoder.bytesToBase64Url(newDataBytes);
        const newRecordsWrite = await TestDataGenerator.generateFromRecordsWrite({
          author,
          existingWrite : recordsWriteMessageData.recordsWrite,
          data          : newDataBytes
        });

        // sanity check that old data and new data are different
        expect(newDataEncoded).not.toBe(Encoder.bytesToBase64Url(recordsWriteMessageData.dataBytes!));

        const newRecordsWriteReply = await dwn.processMessage(tenant, newRecordsWrite.message, { dataStream: newRecordsWrite.dataStream });
        expect(newRecordsWriteReply.status.code).toBe(202);

        // verify new record has overwritten the existing record
        const newRecordsQueryReply = await dwn.processMessage(tenant, recordsQueryMessageData.message);

        expect(newRecordsQueryReply.status.code).toBe(200);
        expect(newRecordsQueryReply.entries).toHaveLength(1);
        expect(newRecordsQueryReply.entries![0].encodedData).toBe(newDataEncoded);

        // try to write the older message to store again and verify that it is not accepted
        const thirdRecordsWriteReply =
          await dwn.processMessage(tenant, recordsWriteMessageData.message, { dataStream: recordsWriteMessageData.dataStream });
        expect(thirdRecordsWriteReply.status.code).toBe(409); // expecting to fail

        // expecting unchanged
        const thirdRecordsQueryReply = await dwn.processMessage(tenant, recordsQueryMessageData.message);
        expect(thirdRecordsQueryReply.status.code).toBe(200);
        expect(thirdRecordsQueryReply.entries).toHaveLength(1);
        expect(thirdRecordsQueryReply.entries![0].encodedData).toBe(newDataEncoded);
      });

      it('should return 409 for an exact duplicate initial RecordsWrite with large data', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        await TestDataGenerator.installDefaultTestModule(dwn, alice);
        const dataBytes = TestDataGenerator.randomBytes(DwnConstant.maxDataSizeAllowedToBeEncoded + 1);
        const { message, dataStream } = await TestDataGenerator.generateRecordsWrite({
          author : alice,
          data   : dataBytes,
        });

        const firstReply = await dwn.processMessage(alice.did, message, { dataStream });
        expect(firstReply.status.code).toBe(202);

        const duplicateReply = await dwn.processMessage(alice.did, message, {
          dataStream: DataStream.fromBytes(dataBytes),
        });
        expect(duplicateReply.status.code).toBe(409);
      });

      it('should store and deduplicate an exact RecordsWrite with empty data', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        await TestDataGenerator.installDefaultTestModule(dwn, alice);
        const data = new Uint8Array();
        const { message } = await TestDataGenerator.generateRecordsWrite({ author: alice, data });
        const messageCid = await Message.getCid(message);

        const firstReply = await dwn.processMessage(alice.did, message, {
          dataStream: DataStream.fromBytes(data),
        });
        expect(firstReply.status.code).toBe(202);
        expect(await messageStore.get(alice.did, messageCid)).toBeDefined();

        const duplicateReply = await dwn.processMessage(alice.did, message, {
          dataStream: DataStream.fromBytes(data),
        });
        expect(duplicateReply.status.code).toBe(409);
      });

      it('should return 409 for an exact duplicate RecordsWrite before mutable parent validation', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();

        const moduleDefinition = nestedModule as ModuleDefinition;
        const modulesConfig = await TestDataGenerator.generateModulesConfigure({
          author: alice,
          moduleDefinition
        });
        const modulesConfigureReply = await dwn.processMessage(alice.did, modulesConfig.message);
        expect(modulesConfigureReply.status.code).toBe(202);

        const parentWrite = await TestDataGenerator.generateRecordsWrite({
          author     : alice,
          module     : moduleDefinition.module,
          modulePath : 'foo',
          schema     : moduleDefinition.types.foo.schema,
          dataFormat : moduleDefinition.types.foo.dataFormats![0],
        });
        const parentWriteReply = await dwn.processMessage(alice.did, parentWrite.message, { dataStream: parentWrite.dataStream });
        expect(parentWriteReply.status.code).toBe(202);

        const childWrite = await TestDataGenerator.generateRecordsWrite({
          author          : alice,
          module          : moduleDefinition.module,
          modulePath      : 'foo/bar',
          schema          : moduleDefinition.types.bar.schema,
          dataFormat      : moduleDefinition.types.bar.dataFormats![0],
          parentContextId : parentWrite.message.contextId,
        });
        const childWriteReply = await dwn.processMessage(alice.did, childWrite.message, { dataStream: childWrite.dataStream });
        expect(childWriteReply.status.code).toBe(202);

        const parentDelete = await RecordsDelete.create({
          recordId : parentWrite.message.recordId,
          signer   : Jws.createSigner(alice),
        });
        const parentDeleteReply = await dwn.processMessage(alice.did, parentDelete.message);
        expect(parentDeleteReply.status.code).toBe(202);

        const duplicateChildReply = await dwn.processMessage(alice.did, childWrite.message, {
          dataStream: DataStream.fromBytes(childWrite.dataBytes!),
        });
        expect(duplicateChildReply.status.code).toBe(409);
      });

      it('should only be able to overwrite existing record if new message CID is larger when `messageTimestamp` value is the same', async () => {
      // start by writing an originating message
        const author = await TestDataGenerator.generatePersona();
        const tenant = author.did;

        // setting up a stub DID resolver
        TestStubGenerator.stubDidResolver(didResolver, [author]);
        await TestDataGenerator.installDefaultTestModule(dwn, author);

        const originatingMessageData = await TestDataGenerator.generateRecordsWrite({
          author,
          data: Encoder.stringToBytes('unused')
        });

        const originatingMessageWriteReply =
          await dwn.processMessage(tenant, originatingMessageData.message, { dataStream: originatingMessageData.dataStream });
        expect(originatingMessageWriteReply.status.code).toBe(202);

        // generate two new RecordsWrite messages with the same `messageTimestamp` value
        const dateModified = Time.getCurrentTimestamp();
        const recordsWrite1 = await TestDataGenerator.generateFromRecordsWrite({
          author,
          existingWrite    : originatingMessageData.recordsWrite,
          messageTimestamp : dateModified
        });
        const recordsWrite2 = await TestDataGenerator.generateFromRecordsWrite({
          author,
          existingWrite    : originatingMessageData.recordsWrite,
          messageTimestamp : dateModified
        });

        // determine the lexicographical order of the two messages
        const message1Cid = await Message.getCid(recordsWrite1.message);
        const message2Cid = await Message.getCid(recordsWrite2.message);
        let newerWrite: GenerateFromRecordsWriteOut;
        let olderWrite: GenerateFromRecordsWriteOut;
        if (message1Cid > message2Cid) {
          newerWrite = recordsWrite1;
          olderWrite = recordsWrite2;
        } else {
          newerWrite = recordsWrite2;
          olderWrite = recordsWrite1;
        }

        // write the message with the smaller lexicographical message CID first
        const recordsWriteReply = await dwn.processMessage(tenant, olderWrite.message, { dataStream: olderWrite.dataStream });
        expect(recordsWriteReply.status.code).toBe(202);

        // query to fetch the record
        const recordsQueryMessageData = await TestDataGenerator.generateRecordsQuery({
          author,
          filter: { recordId: originatingMessageData.message.recordId }
        });

        // verify the data is written
        const recordsQueryReply = await dwn.processMessage(tenant, recordsQueryMessageData.message);
        expect(recordsQueryReply.status.code).toBe(200);
        expect(recordsQueryReply.entries).toHaveLength(1);
        expect(recordsQueryReply.entries![0].descriptor.dataCid)
          .toBe(olderWrite.message.descriptor.dataCid);

        // attempt to write the message with larger lexicographical message CID
        const newRecordsWriteReply = await dwn.processMessage(tenant, newerWrite.message, { dataStream: newerWrite.dataStream });
        expect(newRecordsWriteReply.status.code).toBe(202);

        // verify new record has overwritten the existing record
        const newRecordsQueryReply = await dwn.processMessage(tenant, recordsQueryMessageData.message);
        expect(newRecordsQueryReply.status.code).toBe(200);
        expect(newRecordsQueryReply.entries).toHaveLength(1);
        expect(newRecordsQueryReply.entries![0].descriptor.dataCid)
          .toBe(newerWrite.message.descriptor.dataCid);

        // try to write the message with smaller lexicographical message CID again
        const thirdRecordsWriteReply = await dwn.processMessage(
          tenant,
          olderWrite.message,
          { dataStream: DataStream.fromBytes(olderWrite.dataBytes) } // need to create data stream again since it's already used above
        );
        expect(thirdRecordsWriteReply.status.code).toBe(409); // expecting to fail

        // verify the message in store is still the one with larger lexicographical message CID
        const thirdRecordsQueryReply = await dwn.processMessage(tenant, recordsQueryMessageData.message);
        expect(thirdRecordsQueryReply.status.code).toBe(200);
        expect(thirdRecordsQueryReply.entries).toHaveLength(1);
        expect(thirdRecordsQueryReply.entries![0].descriptor.dataCid)
          .toBe(newerWrite.message.descriptor.dataCid); // expecting unchanged
      });

      it('#690 - should allow data format of a record to be updated to any value', async () => {
        const author = await TestDataGenerator.generatePersona();
        const tenant = author.did;

        TestStubGenerator.stubDidResolver(didResolver, [author]);
        await TestDataGenerator.installDefaultTestModule(dwn, author);

        const initialWriteData = await TestDataGenerator.generateRecordsWrite({ author });
        const initialWriteReply = await dwn.processMessage(tenant, initialWriteData.message, { dataStream: initialWriteData.dataStream });
        expect(initialWriteReply.status.code).toBe(202);

        const newDataFormat = 'any-new-data-format';
        const newDataBytes = TestDataGenerator.randomBytes(100);
        const updateWrite = await RecordsWrite.createFrom({
          recordsWriteMessage : initialWriteData.message,
          dataFormat          : newDataFormat,
          signer              : Jws.createSigner(author),
          data                : newDataBytes
        });

        const newDataStream = DataStream.fromBytes(newDataBytes);
        const updateReply = await dwn.processMessage(tenant, updateWrite.message, { dataStream: newDataStream });
        expect(updateReply.status.code).toBe(202);

        // verify the data format of the record is updated
        const recordsRead = await RecordsRead.create({
          filter : { recordId: initialWriteData.message.recordId },
          signer : Jws.createSigner(author),
        });
        const recordsReadReply = await dwn.processMessage(tenant, recordsRead.message);
        expect(recordsReadReply.status.code).toBe(200);
        expect(recordsReadReply.entry!.recordsWrite?.descriptor.dataFormat).toBe(newDataFormat);
      });

      it('should not allow changes to immutable properties', async () => {
        const author = await TestDataGenerator.generatePersona();
        const tenant = author.did;

        TestStubGenerator.stubDidResolver(didResolver, [author]);
        await TestDataGenerator.installDefaultTestModule(dwn, author);

        const initialWriteData = await TestDataGenerator.generateRecordsWrite({ author });
        const initialWriteReply = await dwn.processMessage(tenant, initialWriteData.message, { dataStream: initialWriteData.dataStream });
        expect(initialWriteReply.status.code).toBe(202);

        const recordId = initialWriteData.message.recordId;
        const dateCreated = initialWriteData.message.descriptor.dateCreated;
        const schema = initialWriteData.message.descriptor.schema;

        // dateCreated test
        let childMessageData = await TestDataGenerator.generateRecordsWrite({
          author,
          recordId,
          schema,
          dateCreated : Time.getCurrentTimestamp(), // should not be allowed to be modified
          dataFormat  : initialWriteData.message.descriptor.dataFormat
        });

        let reply = await dwn.processMessage(tenant, childMessageData.message, { dataStream: childMessageData.dataStream });

        expect(reply.status.code).toBe(400);
        expect(reply.status.detail).toContain('immutable RecordsWrite properties cannot be changed.');

        // schema test
        childMessageData = await TestDataGenerator.generateRecordsWrite({
          author,
          recordId,
          schema     : 'should-not-allowed-to-be-modified',
          dateCreated,
          dataFormat : initialWriteData.message.descriptor.dataFormat
        });

        reply = await dwn.processMessage(tenant, childMessageData.message, { dataStream: childMessageData.dataStream });

        expect(reply.status.code).toBe(400);
        expect(reply.status.detail).toContain('immutable RecordsWrite properties cannot be changed.');
      });

      it('should not leak immutable properties before authenticating a forged RecordsWrite', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        const bob = await TestDataGenerator.generateDidKeyPersona();
        const mallory = await TestDataGenerator.generatePersona();
        await TestDataGenerator.installDefaultTestModule(dwn, alice);

        const initialWrite = await TestDataGenerator.generateRecordsWrite({
          author    : alice,
          recipient : bob.did,
        });
        const initialReply = await dwn.processMessage(alice.did, initialWrite.message, { dataStream: initialWrite.dataStream });
        expect(initialReply.status.code).toBe(202);

        const forgedWrite = await TestDataGenerator.generateRecordsWrite({
          author      : mallory,
          recordId    : initialWrite.message.recordId,
          recipient   : mallory.did,
          module      : initialWrite.message.descriptor.module,
          modulePath  : initialWrite.message.descriptor.modulePath,
          schema      : initialWrite.message.descriptor.schema,
          dataFormat  : initialWrite.message.descriptor.dataFormat,
          dateCreated : initialWrite.message.descriptor.dateCreated,
        });

        const reply = await dwn.processMessage(alice.did, forgedWrite.message, { dataStream: forgedWrite.dataStream });

        expect(reply.status.code).toBe(401);
        expect(reply.status.detail).not.toContain(bob.did);
        expect(reply.status.detail).not.toContain('recipient is an immutable property');
        expect(reply.status.detail).not.toContain(DwnErrorCode.RecordsWriteImmutablePropertyChanged);
      });

      it('should inherit data from previous RecordsWrite given a matching dataCid and dataSize and no dataStream', async () => {
        const author = await TestDataGenerator.generatePersona();
        const tenant = author.did;

        TestStubGenerator.stubDidResolver(didResolver, [author]);
        await TestDataGenerator.installDefaultTestModule(dwn, author);

        const { message, dataStream, dataBytes } = await TestDataGenerator.generateRecordsWrite({
          author,
          published: false
        });

        const initialWriteReply = await dwn.processMessage(tenant, message, { dataStream });
        expect(initialWriteReply.status.code).toBe(202);

        const write2 = await RecordsWrite.createFrom({
          recordsWriteMessage : message,
          published           : true,
          signer              : Jws.createSigner(author),
        });

        const writeUpdateReply = await dwn.processMessage(tenant, write2.message);
        expect(writeUpdateReply.status.code).toBe(202);
        const readMessage = await RecordsRead.create({
          filter: {
            recordId: message.recordId,
          }
        });

        const readMessageReply = await dwn.processMessage(tenant, readMessage.message);
        expect(readMessageReply.status.code).toBe(200);
        expect(readMessageReply.entry!.recordsWrite).toBeDefined();
        const data = await DataStream.toBytes(readMessageReply.entry!.data!);
        expect(data).toEqual(dataBytes);
      });

      it('should allow an initial `RecordsWrite` to be written without supplying data', async () => {
        //scenario:  you have an initial write without the data and a subsequent write with data to be able to write.
        // the DWN should accept an initial write without data, however prevent the user from querying for it until it's updated.

        const alice = await TestDataGenerator.generateDidKeyPersona();
        await TestDataGenerator.installDefaultTestModule(dwn, alice);

        const { recordsWrite } = await TestDataGenerator.generateRecordsWrite({ author: alice });

        // simulate synchronize of pruned initial `RecordsWrite`
        const reply = await dwn.processMessage(alice.did, recordsWrite.message);
        expect(reply.status.code).toBe(204);

        // verify `RecordsWrite` inserted is not returned with a query
        const recordsQueryMessageData = await TestDataGenerator.generateRecordsQuery({
          author : alice,
          filter : { recordId: recordsWrite.message.recordId }
        });
        const recordsQueryReply = await dwn.processMessage(alice.did, recordsQueryMessageData.message);

        expect(recordsQueryReply.status.code).toBe(200);
        expect(recordsQueryReply.entries).toHaveLength(0);

        // generate and write a new `RecordsWrite` to overwrite the existing record
        const newDataBytes = Encoder.stringToBytes('new data');
        const newDataEncoded = Encoder.bytesToBase64Url(newDataBytes);
        const newRecordsWrite = await TestDataGenerator.generateFromRecordsWrite({
          author        : alice,
          existingWrite : recordsWrite,
          data          : newDataBytes
        });

        const newRecordsWriteReply = await dwn.processMessage(alice.did, newRecordsWrite.message, { dataStream: newRecordsWrite.dataStream });
        expect(newRecordsWriteReply.status.code).toBe(202);

        // verify new `RecordsWrite` has overwritten the existing record with new data
        const newRecordsQueryReply = await dwn.processMessage(alice.did, recordsQueryMessageData.message);

        expect(newRecordsQueryReply.status.code).toBe(200);
        expect(newRecordsQueryReply.entries).toHaveLength(1);
        expect(newRecordsQueryReply.entries![0].encodedData).toBe(newDataEncoded);
      });

      it('should not allow non-initial writes to be written without supplying data', async () => {
        //scenario:  you have an initial write without the data and a subsequent write with data to be able to write.
        // the DWN should accept an initial write without data, however prevent the user from querying for it until it's updated.

        const alice = await TestDataGenerator.generateDidKeyPersona();
        await TestDataGenerator.installDefaultTestModule(dwn, alice);

        // write a record into the dwn
        const { recordsWrite, dataStream, dataBytes } = await TestDataGenerator.generateRecordsWrite({ author: alice });
        const reply = await dwn.processMessage(alice.did, recordsWrite.message, { dataStream });
        expect(reply.status.code).toBe(202);

        // verify `RecordsWrite` inserted can be queried
        const recordsQueryMessageData = await TestDataGenerator.generateRecordsQuery({
          author : alice,
          filter : { recordId: recordsWrite.message.recordId }
        });
        const recordsQueryReply = await dwn.processMessage(alice.did, recordsQueryMessageData.message);

        expect(recordsQueryReply.status.code).toBe(200);
        expect(recordsQueryReply.entries).toHaveLength(1);

        // generate and write a new `RecordsWrite` to overwrite the existing record
        const newDataBytes = Encoder.stringToBytes('new data');
        const newRecordsWrite = await TestDataGenerator.generateFromRecordsWrite({
          author        : alice,
          existingWrite : recordsWrite,
          data          : newDataBytes
        });

        // records write should be rejected.
        const newRecordsWriteReply = await dwn.processMessage(alice.did, newRecordsWrite.message);
        expect(newRecordsWriteReply.status.code).toBe(400);
        expect(newRecordsWriteReply.status.detail).toContain(DwnErrorCode.RecordsWriteDataCidMismatch);

        // verify the original `RecordsWrite` and data are still available
        const newRecordsQueryReply = await dwn.processMessage(alice.did, recordsQueryMessageData.message);

        expect(newRecordsQueryReply.status.code).toBe(200);
        expect(newRecordsQueryReply.entries).toHaveLength(1);
        const originalEncodedData = Encoder.bytesToBase64Url(dataBytes!);
        expect(newRecordsQueryReply.entries![0].encodedData).toBe(originalEncodedData);
      });

      describe('should inherit data from previous RecordsWrite given a matching dataCid and dataSize and no dataStream', () => {
        it('with data above the threshold for encodedData', async () => {
          const author = await TestDataGenerator.generatePersona();
          const tenant = author.did;

          TestStubGenerator.stubDidResolver(didResolver, [author]);
          await TestDataGenerator.installDefaultTestModule(dwn, author);

          const { message, dataStream, dataBytes } = await TestDataGenerator.generateRecordsWrite({
            author,
            data      : TestDataGenerator.randomBytes(DwnConstant.maxDataSizeAllowedToBeEncoded + 1),
            published : false
          });

          const initialWriteReply = await dwn.processMessage(tenant, message, { dataStream });
          expect(initialWriteReply.status.code).toBe(202);

          const write2 = await RecordsWrite.createFrom({
            recordsWriteMessage : message,
            published           : true,
            signer              : Jws.createSigner(author),
          });

          const writeUpdateReply = await dwn.processMessage(tenant, write2.message);
          expect(writeUpdateReply.status.code).toBe(202);
          const readMessage = await RecordsRead.create({
            filter: {
              recordId: message.recordId,
            }
          });

          const readMessageReply = await dwn.processMessage(tenant, readMessage.message);
          expect(readMessageReply.status.code).toBe(200);
          expect(readMessageReply.entry!.recordsWrite).toBeDefined();
          const data = await DataStream.toBytes(readMessageReply.entry!.data!);
          expect(data).toEqual(dataBytes);
        });

        it('with data equal to or below the threshold for encodedData', async () => {
          const author = await TestDataGenerator.generatePersona();
          const tenant = author.did;

          TestStubGenerator.stubDidResolver(didResolver, [author]);
          await TestDataGenerator.installDefaultTestModule(dwn, author);

          const { message, dataStream, dataBytes } = await TestDataGenerator.generateRecordsWrite({
            author,
            data      : TestDataGenerator.randomBytes(DwnConstant.maxDataSizeAllowedToBeEncoded),
            published : false
          });

          const initialWriteReply = await dwn.processMessage(tenant, message, { dataStream });
          expect(initialWriteReply.status.code).toBe(202);

          const write2 = await RecordsWrite.createFrom({
            recordsWriteMessage : message,
            published           : true,
            signer              : Jws.createSigner(author),
          });

          const writeUpdateReply = await dwn.processMessage(tenant, write2.message);
          expect(writeUpdateReply.status.code).toBe(202);
          const readMessage = await RecordsRead.create({
            filter: {
              recordId: message.recordId,
            }
          });

          const readMessageReply = await dwn.processMessage(tenant, readMessage.message);
          expect(readMessageReply.status.code).toBe(200);
          expect(readMessageReply.entry!.recordsWrite).toBeDefined();
          const data = await DataStream.toBytes(readMessageReply.entry!.data!);
          expect(data).toEqual(dataBytes);
        });
      });

      describe('should return 400 if actual data size mismatches with `dataSize` in descriptor', () => {
        it('with dataStream and `dataSize` larger than encodedData threshold', async () => {
          const alice = await TestDataGenerator.generateDidKeyPersona();
          await TestDataGenerator.installDefaultTestModule(dwn, alice);
          const { message, dataStream } = await TestDataGenerator.generateRecordsWrite({
            author : alice,
            data   : TestDataGenerator.randomBytes(DwnConstant.maxDataSizeAllowedToBeEncoded + 1)
          });

          // replace the dataSize to simulate mismatch, will need to generate `recordId`, `contextId`, and `authorization` property again
          message.descriptor.dataSize = DwnConstant.maxDataSizeAllowedToBeEncoded + 100;
          const descriptorCid = await Cid.computeCid(message.descriptor);
          const recordId = await RecordsWrite.getEntryId(alice.did, message.descriptor);
          const contextId = recordId; // contextId is deterministic: for root records it equals recordId
          const signer = Jws.createSigner(alice);
          const signature = await RecordsWrite.createSignerSignature({
            recordId,
            contextId,
            descriptorCid,
            attestation : message.attestation,
            encryption  : message.encryption,
            signer
          });
          message.recordId = recordId;
          message.contextId = contextId;
          message.authorization = { signature };

          const reply = await dwn.processMessage(alice.did, message, { dataStream });
          expect(reply.status.code).toBe(400);
          expect(reply.status.detail).toContain(DwnErrorCode.RecordsWriteDataSizeMismatch);
        });

        it('with only `dataSize` larger than encodedData threshold', async () => {
          const alice = await TestDataGenerator.generateDidKeyPersona();
          await TestDataGenerator.installDefaultTestModule(dwn, alice);
          const { message, dataStream } = await TestDataGenerator.generateRecordsWrite({
            author : alice,
            data   : TestDataGenerator.randomBytes(DwnConstant.maxDataSizeAllowedToBeEncoded)
          });

          // replace the dataSize to simulate mismatch, will need to generate `recordId`, `contextId`, and `authorization` property again
          message.descriptor.dataSize = DwnConstant.maxDataSizeAllowedToBeEncoded + 100;
          const descriptorCid = await Cid.computeCid(message.descriptor);
          const recordId = await RecordsWrite.getEntryId(alice.did, message.descriptor);
          const contextId = recordId; // contextId is deterministic: for root records it equals recordId
          const signer = Jws.createSigner(alice);
          const signature = await RecordsWrite.createSignerSignature({
            recordId,
            contextId,
            descriptorCid,
            attestation : message.attestation,
            encryption  : message.encryption,
            signer
          });
          message.recordId = recordId;
          message.contextId = contextId;
          message.authorization = { signature };

          const reply = await dwn.processMessage(alice.did, message, { dataStream });
          expect(reply.status.code).toBe(400);
          expect(reply.status.detail).toContain(DwnErrorCode.RecordsWriteDataSizeMismatch);
        });

        it('with only dataStream larger than encodedData threshold', async () => {
          const alice = await TestDataGenerator.generateDidKeyPersona();
          await TestDataGenerator.installDefaultTestModule(dwn, alice);
          const { message, dataStream } = await TestDataGenerator.generateRecordsWrite({
            author : alice,
            data   : TestDataGenerator.randomBytes(DwnConstant.maxDataSizeAllowedToBeEncoded + 1)
          });

          // replace the dataSize to simulate mismatch, will need to generate `recordId`, `contextId`, and `authorization` property again
          message.descriptor.dataSize = 1;
          const descriptorCid = await Cid.computeCid(message.descriptor);
          const recordId = await RecordsWrite.getEntryId(alice.did, message.descriptor);
          const contextId = recordId; // contextId is deterministic: for root records it equals recordId
          const signer = Jws.createSigner(alice);
          const signature = await RecordsWrite.createSignerSignature({
            recordId,
            contextId,
            descriptorCid,
            attestation : message.attestation,
            encryption  : message.encryption,
            signer
          });
          message.recordId = recordId;
          message.contextId = contextId;
          message.authorization = { signature };

          const reply = await dwn.processMessage(alice.did, message, { dataStream });
          expect(reply.status.code).toBe(400);
          expect(reply.status.detail).toContain(DwnErrorCode.RecordsWriteDataSizeMismatch);
        });

        it('with both `dataSize` and dataStream below than encodedData threshold', async () => {
          const alice = await TestDataGenerator.generateDidKeyPersona();
          await TestDataGenerator.installDefaultTestModule(dwn, alice);
          const { message, dataStream } = await TestDataGenerator.generateRecordsWrite({
            author: alice
          });

          // replace the dataSize to simulate mismatch, will need to generate `recordId`, `contextId`, and `authorization` property again
          message.descriptor.dataSize = 1;
          const descriptorCid = await Cid.computeCid(message.descriptor);
          const recordId = await RecordsWrite.getEntryId(alice.did, message.descriptor);
          const contextId = recordId; // contextId is deterministic: for root records it equals recordId
          const signer = Jws.createSigner(alice);
          const signature = await RecordsWrite.createSignerSignature({
            recordId,
            contextId,
            descriptorCid,
            attestation : message.attestation,
            encryption  : message.encryption,
            signer
          });
          message.recordId = recordId;
          message.contextId = contextId;
          message.authorization = { signature };

          const reply = await dwn.processMessage(alice.did, message, { dataStream });
          expect(reply.status.code).toBe(400);
          expect(reply.status.detail).toContain(DwnErrorCode.RecordsWriteDataSizeMismatch);
        });
      });

      it('should return 400 for data CID mismatch with both dataStream and `dataSize` larger than encodedData threshold', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        await TestDataGenerator.installDefaultTestModule(dwn, alice);
        const { message } = await TestDataGenerator.generateRecordsWrite({
          author : alice,
          data   : TestDataGenerator.randomBytes(DwnConstant.maxDataSizeAllowedToBeEncoded + 1)
        });
        const dataStream =
          DataStream.fromBytes(TestDataGenerator.randomBytes(DwnConstant.maxDataSizeAllowedToBeEncoded + 1)); // mismatch data stream

        const reply = await dwn.processMessage(alice.did, message, { dataStream });
        expect(reply.status.code).toBe(400);
        expect(reply.status.detail).toContain(DwnErrorCode.RecordsWriteDataCidMismatch);
      });

      it('should return 400 for data CID mismatch with `dataSize` larger than encodedData threshold', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        await TestDataGenerator.installDefaultTestModule(dwn, alice);
        const { message } = await TestDataGenerator.generateRecordsWrite({
          author : alice,
          data   : TestDataGenerator.randomBytes(DwnConstant.maxDataSizeAllowedToBeEncoded + 1)
        });
        const dataStream =
          DataStream.fromBytes(TestDataGenerator.randomBytes(DwnConstant.maxDataSizeAllowedToBeEncoded)); // mismatch data stream

        const reply = await dwn.processMessage(alice.did, message, { dataStream });
        expect(reply.status.code).toBe(400);
        expect(reply.status.detail).toContain(DwnErrorCode.RecordsWriteDataCidMismatch);
      });

      it('should return 400 for data CID mismatch with dataStream larger than encodedData threshold', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        await TestDataGenerator.installDefaultTestModule(dwn, alice);
        const { message } = await TestDataGenerator.generateRecordsWrite({
          author : alice,
          data   : TestDataGenerator.randomBytes(DwnConstant.maxDataSizeAllowedToBeEncoded)
        });
        const dataStream =
          DataStream.fromBytes(TestDataGenerator.randomBytes(DwnConstant.maxDataSizeAllowedToBeEncoded + 1)); // mismatch data stream

        const reply = await dwn.processMessage(alice.did, message, { dataStream });
        expect(reply.status.code).toBe(400);
        expect(reply.status.detail).toContain(DwnErrorCode.RecordsWriteDataCidMismatch);
      });

      it('should return 400 for data CID mismatch with both dataStream and `dataSize` below than encodedData threshold', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        await TestDataGenerator.installDefaultTestModule(dwn, alice);
        const { message } = await TestDataGenerator.generateRecordsWrite({
          author : alice,
          data   : TestDataGenerator.randomBytes(DwnConstant.maxDataSizeAllowedToBeEncoded)
        });
        const dataStream =
          DataStream.fromBytes(TestDataGenerator.randomBytes(DwnConstant.maxDataSizeAllowedToBeEncoded)); // mismatch data stream

        const reply = await dwn.processMessage(alice.did, message, { dataStream });
        expect(reply.status.code).toBe(400);
        expect(reply.status.detail).toContain(DwnErrorCode.RecordsWriteDataCidMismatch);
      });

      it('#359 - should not allow access of data by referencing a different`dataCid` in "modify" `RecordsWrite` with large data', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        await TestDataGenerator.installDefaultTestModule(dwn, alice);

        // alice writes a record
        const dataString = TestDataGenerator.randomString(DwnConstant.maxDataSizeAllowedToBeEncoded + 1);
        const dataSize = dataString.length;
        const data = Encoder.stringToBytes(dataString);
        const dataCid = await Cid.computeDagPbCidFromBytes(data);

        const write1 = await TestDataGenerator.generateRecordsWrite({
          author: alice,
          data,
        });

        const write1Reply = await dwn.processMessage(alice.did, write1.message, { dataStream: write1.dataStream });
        expect(write1Reply.status.code).toBe(202);

        // alice writes another record (which will be modified later)
        const write2 = await TestDataGenerator.generateRecordsWrite({ author: alice });
        const write2Reply = await dwn.processMessage(alice.did, write2.message, { dataStream: write2.dataStream });
        expect(write2Reply.status.code).toBe(202);

        // modify write2 by referencing the `dataCid` in write1 (which should not be allowed)
        const write2Change = await TestDataGenerator.generateRecordsWrite({
          author      : alice,
          recipient   : write2.message.descriptor.recipient,
          recordId    : write2.message.recordId,
          dateCreated : write2.message.descriptor.dateCreated,
          modulePath  : write2.message.descriptor.modulePath,
          schema      : write2.message.descriptor.schema,
          dataFormat  : write2.message.descriptor.dataFormat,
          // unauthorized reference to data in write1
          dataCid,
          dataSize
        });
        const write2ChangeReply = await dwn.processMessage(alice.did, write2Change.message);
        expect(write2ChangeReply.status.code).toBe(400); // should be disallowed
        expect(write2ChangeReply.status.detail).toContain(DwnErrorCode.RecordsWriteDataCidMismatch);

        // further sanity test to make sure the change is not written, ie. write2 still has the original data
        const read = await RecordsRead.create({
          filter: {
            recordId: write2.message.recordId,
          },
          signer: Jws.createSigner(alice)
        });

        const readReply = await dwn.processMessage(alice.did, read.message);
        expect(readReply.status.code).toBe(200);

        const readDataBytes = await DataStream.toBytes(readReply.entry!.data!);
        expect(ArrayUtility.byteArraysEqual(readDataBytes, write2.dataBytes!)).toBe(true);
      });

      it('#359 - should not allow access of data by referencing a different`dataCid` in "modify" `RecordsWrite`', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        await TestDataGenerator.installDefaultTestModule(dwn, alice);

        // alice writes a record
        const dataString = TestDataGenerator.randomString(DwnConstant.maxDataSizeAllowedToBeEncoded);
        const dataSize = dataString.length;
        const data = Encoder.stringToBytes(dataString);
        const dataCid = await Cid.computeDagPbCidFromBytes(data);

        const write1 = await TestDataGenerator.generateRecordsWrite({
          author: alice,
          data,
        });

        const write1Reply = await dwn.processMessage(alice.did, write1.message, { dataStream: write1.dataStream });
        expect(write1Reply.status.code).toBe(202);

        // alice writes another record (which will be modified later)
        const write2 = await TestDataGenerator.generateRecordsWrite({ author: alice });
        const write2Reply = await dwn.processMessage(alice.did, write2.message, { dataStream: write2.dataStream });
        expect(write2Reply.status.code).toBe(202);

        // modify write2 by referencing the `dataCid` in write1 (which should not be allowed)
        const write2Change = await TestDataGenerator.generateRecordsWrite({
          author      : alice,
          recipient   : write2.message.descriptor.recipient,
          recordId    : write2.message.recordId,
          dateCreated : write2.message.descriptor.dateCreated,
          modulePath  : write2.message.descriptor.modulePath,
          schema      : write2.message.descriptor.schema,
          dataFormat  : write2.message.descriptor.dataFormat,
          // unauthorized reference to data in write1
          dataCid,
          dataSize
        });
        const write2ChangeReply = await dwn.processMessage(alice.did, write2Change.message);
        expect(write2ChangeReply.status.code).toBe(400); // should be disallowed
        expect(write2ChangeReply.status.detail).toContain(DwnErrorCode.RecordsWriteDataCidMismatch);

        // further sanity test to make sure the change is not written, ie. write2 still has the original data
        const read = await RecordsRead.create({
          filter: {
            recordId: write2.message.recordId,
          },
          signer: Jws.createSigner(alice)
        });

        const readReply = await dwn.processMessage(alice.did, read.message);
        expect(readReply.status.code).toBe(200);

        const readDataBytes = await DataStream.toBytes(readReply.entry!.data!);
        expect(ArrayUtility.byteArraysEqual(readDataBytes, write2.dataBytes!)).toBe(true);
      });

      describe('initial write & subsequent write tests', () => {
        describe('createFrom()', () => {
          it('should accept a published RecordsWrite using createFrom() without specifying `data` or `datePublished`', async () => {
            const data = Encoder.stringToBytes('test');
            const encodedData = Encoder.bytesToBase64Url(data);

            const author = await TestDataGenerator.generatePersona();
            const tenant = author.did;

            // setting up a stub DID resolver
            TestStubGenerator.stubDidResolver(didResolver, [author]);
            await TestDataGenerator.installDefaultTestModule(dwn, author);

            // new record
            const { message, recordsWrite, dataStream } = await TestDataGenerator.generateRecordsWrite({
              author,
              published: false,
              data,
            });

            const reply = await dwn.processMessage(tenant, message, { dataStream });
            expect(reply.status.code).toBe(202);

            // changing the `published` property
            const newWrite = await RecordsWrite.createFrom({
              recordsWriteMessage : recordsWrite.message,
              published           : true,
              signer              : Jws.createSigner(author)
            });

            const newWriteReply = await dwn.processMessage(tenant, newWrite.message);
            expect(newWriteReply.status.code).toBe(202);

            // verify the new record state can be queried
            const recordsQueryMessageData = await TestDataGenerator.generateRecordsQuery({
              author,
              filter: { recordId: message.recordId }
            });

            const recordsQueryReply = await dwn.processMessage(tenant, recordsQueryMessageData.message);
            expect(recordsQueryReply.status.code).toBe(200);
            expect(recordsQueryReply.entries).toHaveLength(1);
            expect(recordsQueryReply.entries![0].descriptor.published).toBe(true);

            // very importantly verify the original data is still returned
            expect(recordsQueryReply.entries![0].encodedData).toBe(encodedData);
          });

          it('should inherit parent published state when using createFrom() to create RecordsWrite', async () => {
            const author = await TestDataGenerator.generatePersona();
            const tenant = author.did;

            // setting up a stub DID resolver
            TestStubGenerator.stubDidResolver(didResolver, [author]);
            await TestDataGenerator.installDefaultTestModule(dwn, author);

            const { message, recordsWrite, dataStream } = await TestDataGenerator.generateRecordsWrite({
              author,
              published: true
            });
            const reply = await dwn.processMessage(tenant, message, { dataStream });

            expect(reply.status.code).toBe(202);

            const newData = Encoder.stringToBytes('new data');
            const newWrite = await RecordsWrite.createFrom({
              recordsWriteMessage : recordsWrite.message,
              data                : newData,
              signer              : Jws.createSigner(author)
            });

            const newWriteReply = await dwn.processMessage(tenant, newWrite.message, { dataStream: DataStream.fromBytes(newData) });

            expect(newWriteReply.status.code).toBe(202);

            // verify the new record state can be queried
            const recordsQueryMessageData = await TestDataGenerator.generateRecordsQuery({
              author,
              filter: { recordId: message.recordId }
            });

            const recordsQueryReply = await dwn.processMessage(tenant, recordsQueryMessageData.message);
            expect(recordsQueryReply.status.code).toBe(200);
            expect(recordsQueryReply.entries).toHaveLength(1);

            const recordsWriteReturned = recordsQueryReply.entries![0];
            expect(recordsWriteReturned.encodedData).toBe(Encoder.bytesToBase64Url(newData));
            expect(recordsWriteReturned.descriptor.published).toBe(true);
            expect(recordsWriteReturned.descriptor.datePublished).toBe(message.descriptor.datePublished);
          });
        });

        it('should fail with 400 if modifying a record but its initial write cannot be found in DB', async () => {
          const recordId = await TestDataGenerator.randomCborSha256Cid();
          const { message, author, dataStream } = await TestDataGenerator.generateRecordsWrite({
            recordId,
            data: Encoder.stringToBytes('anything') // simulating modification of a message
          });
          const tenant = author.did;

          TestStubGenerator.stubDidResolver(didResolver, [author]);
          await TestDataGenerator.installDefaultTestModule(dwn, author);
          const reply = await dwn.processMessage(tenant, message, { dataStream });

          expect(reply.status.code).toBe(400);
          expect(reply.status.detail).toContain(DwnErrorCode.RecordsWriteGetInitialWriteNotFound);
        });

        it('should return 400 if `dateCreated` and `messageTimestamp` are not the same in an initial write', async () => {
          const { author, message, dataStream } = await TestDataGenerator.generateRecordsWrite({
            dateCreated      : '2023-01-10T10:20:30.405060Z',
            messageTimestamp : Time.getCurrentTimestamp() // this always generate a different timestamp
          });
          const tenant = author.did;

          TestStubGenerator.stubDidResolver(didResolver, [author]);
          await TestDataGenerator.installDefaultTestModule(dwn, author);

          const reply = await dwn.processMessage(tenant, message, { dataStream });

          expect(reply.status.code).toBe(400);
          expect(reply.status.detail).toContain('must match dateCreated');
        });

        it('should return 400 if `contextId` in an initial module-base write mismatches with the expected deterministic `contextId`', async () => {
        // generate a message with module so that computed contextId is also computed and included in message
          const { message, dataStream, author } = await TestDataGenerator.generateRecordsWrite({ module: 'http://any.value', modulePath: 'any/value' });

          message.contextId = await TestDataGenerator.randomCborSha256Cid(); // make contextId mismatch from computed value

          TestStubGenerator.stubDidResolver(didResolver, [author]);

          const reply = await dwn.processMessage('unused-tenant-DID', message, { dataStream });
          expect(reply.status.code).toBe(400);
          expect(reply.status.detail).toContain('does not match deterministic contextId');
        });

        describe('retained record messages', () => {
          it('should add an entry to the message store on initial write', async () => {
            const author = await TestDataGenerator.generatePersona();
            TestStubGenerator.stubDidResolver(didResolver, [author]);
            await TestDataGenerator.installDefaultTestModule(dwn, author);

            const { message, dataStream } = await TestDataGenerator.generateRecordsWrite({ author });
            const reply = await dwn.processMessage(author.did, message, { dataStream });
            expect(reply.status.code).toBe(202);

            const messageCid = await Message.getCid(message);
            expect(await messageStore.get(author.did, messageCid)).toBeDefined();
          });

          it('should only keep first write and latest write when subsequent writes happen', async () => {
            const author = await TestDataGenerator.generatePersona();
            TestStubGenerator.stubDidResolver(didResolver, [author]);
            await TestDataGenerator.installDefaultTestModule(dwn, author);

            const { message, dataStream, recordsWrite } = await TestDataGenerator.generateRecordsWrite({ author });
            const reply = await dwn.processMessage(author.did, message, { dataStream });
            expect(reply.status.code).toBe(202);

            const newWrite = await RecordsWrite.createFrom({
              recordsWriteMessage : recordsWrite.message,
              published           : true,
              signer              : Jws.createSigner(author)
            });

            const newWriteReply = await dwn.processMessage(author.did, newWrite.message);
            expect(newWriteReply.status.code).toBe(202);

            const newestWrite = await RecordsWrite.createFrom({
              recordsWriteMessage : recordsWrite.message,
              published           : true,
              signer              : Jws.createSigner(author)
            });

            const newestWriteReply = await dwn.processMessage(author.did, newestWrite.message);
            expect(newestWriteReply.status.code).toBe(202);

            const deletedMessageCid = await Message.getCid(newWrite.message);
            const { messages } = await messageStore.query(author.did, [{ recordId: message.recordId }]);
            expect(messages).toHaveLength(2); // first write + latest write

            const retainedCids = await Promise.all(messages.map((storedMessage) => Message.getCid(storedMessage)));
            expect(retainedCids).not.toContain(deletedMessageCid);
          });
        });

      });

      describe('module based writes', () => {
        it('should enforce the validated squash policy without a second module lookup', async () => {
          const alice = await TestDataGenerator.generateDidKeyPersona();
          const module = 'http://single-squash-policy-lookup.xyz';
          const olderTimestamp = Time.createOffsetTimestamp({ seconds: 5 });
          const squashTimestamp = Time.createOffsetTimestamp({ seconds: 10 });
          const olderRecord = await TestDataGenerator.generateRecordsWrite({
            author           : alice,
            module,
            modulePath       : 'entry',
            messageTimestamp : olderTimestamp,
            dateCreated      : olderTimestamp,
          });
          const squashRecord = await TestDataGenerator.generateRecordsWrite({
            author           : alice,
            module,
            modulePath       : 'entry',
            messageTimestamp : squashTimestamp,
            dateCreated      : squashTimestamp,
            squash           : true,
          });

          const messageStoreStub = sinon.createStubInstance(MessageStoreLevel);
          messageStoreStub.query.resolves({ messages: [] });
          const dataStoreStub = sinon.createStubInstance(DataStoreLevel);
          const validationStateReader = createTestValidationStateReader({
            messageStore : messageStoreStub,
            dataStore    : dataStoreStub,
          });
          const moduleLookup = sinon.stub(validationStateReader, 'fetchModuleDefinition').rejects(
            new Error('a redundant policy lookup would fail'),
          );
          const squashLookup = sinon.stub(validationStateReader, 'fetchLatestSquashRecordAtScope').resolves(
            squashRecord.message,
          );
          const validateReferentialIntegrity = sinon.stub(
            ModuleAuthorization,
            'validateReferentialIntegrity',
          ).resolves({ $squash: true });
          const recordsWriteHandler = new RecordsWriteHandler({
            didResolver  : TestStubGenerator.createDidResolverStub(alice),
            messageStore : messageStoreStub,
            dataStore    : dataStoreStub,
            coreModules  : new CoreModuleRegistry(),
            eventLog,
            validationStateReader,
          });

          const reply = await recordsWriteHandler.handle({
            tenant     : alice.did,
            message    : olderRecord.message,
            dataStream : olderRecord.dataStream,
          });

          expect(reply.status.code).toBe(409);
          expect(reply.status.errorCode).toBe(DwnErrorCode.ModuleAuthorizationSquashBackstop);
          sinon.assert.calledOnce(validateReferentialIntegrity);
          sinon.assert.notCalled(moduleLookup);
          sinon.assert.calledOnceWithExactly(squashLookup, {
            tenant          : alice.did,
            module,
            modulePath      : 'entry',
            contextIdPrefix : undefined,
          });
        });

        it('should allow write with allow-anyone rule', async () => {
          // scenario: Bob writes into Alice's DWN given Alice's "email" module allow-anyone rule

          // write a module definition with an allow-anyone rule
          const moduleDefinition = emailModuleDefinition as ModuleDefinition;
          const alice = await TestDataGenerator.generatePersona();
          const bob = await TestDataGenerator.generatePersona();

          const modulesConfig = await TestDataGenerator.generateModulesConfigure({
            author: alice,
            moduleDefinition
          });

          // setting up a stub DID resolver
          TestStubGenerator.stubDidResolver(didResolver, [alice, bob]);

          const modulesConfigureReply = await dwn.processMessage(alice.did, modulesConfig.message);
          expect(modulesConfigureReply.status.code).toBe(202);

          // generate a `RecordsWrite` message from bob
          const bobData = Encoder.stringToBytes('data from bob');
          const emailFromBob = await TestDataGenerator.generateRecordsWrite(
            {
              author     : bob,
              module     : moduleDefinition.module,
              modulePath : 'email',
              schema     : moduleDefinition.types.email.schema,
              dataFormat : moduleDefinition.types.email.dataFormats![0],
              data       : bobData
            }
          );

          const bobWriteReply = await dwn.processMessage(alice.did, emailFromBob.message, { dataStream: emailFromBob.dataStream });
          expect(bobWriteReply.status.code).toBe(202);

          // verify bob's message got written to the DB
          const messageDataForQueryingBobsWrite = await TestDataGenerator.generateRecordsQuery({
            author : alice,
            filter : { recordId: emailFromBob.message.recordId }
          });
          const bobRecordsQueryReply = await dwn.processMessage(alice.did, messageDataForQueryingBobsWrite.message);
          expect(bobRecordsQueryReply.status.code).toBe(200);
          expect(bobRecordsQueryReply.entries).toHaveLength(1);
          expect(bobRecordsQueryReply.entries![0].encodedData).toBe(Encoder.bytesToBase64Url(bobData));
        });

        it('should allow co-update with allow-anyone rule', async () => {
          // scenario: Alice creates a record on her DWN, and Bob (anyone) is able to update it. Bob is not able to
          //           create a record.

          const alice = await TestDataGenerator.generateDidKeyPersona();
          const bob = await TestDataGenerator.generateDidKeyPersona();

          const moduleDefinition = anyoneCollaborateModuleDefinition;

          const modulesConfig = await TestDataGenerator.generateModulesConfigure({
            author: alice,
            moduleDefinition
          });
          const modulesConfigureReply = await dwn.processMessage(alice.did, modulesConfig.message);
          expect(modulesConfigureReply.status.code).toBe(202);

          // Alice creates a doc
          const docRecord = await TestDataGenerator.generateRecordsWrite({
            author     : alice,
            recipient  : alice.did,
            module     : moduleDefinition.module,
            modulePath : 'doc'
          });
          const docRecordsReply = await dwn.processMessage(alice.did, docRecord.message, { dataStream: docRecord.dataStream });
          expect(docRecordsReply.status.code).toBe(202);

          // Bob updates Alice's doc
          const bobsData = await TestDataGenerator.randomBytes(10);
          const docUpdateRecord = await TestDataGenerator.generateFromRecordsWrite({
            author        : bob,
            existingWrite : docRecord.recordsWrite,
            data          : bobsData
          });
          const docUpdateRecordsReply = await dwn.processMessage(alice.did, docUpdateRecord.message, { dataStream: docUpdateRecord.dataStream });
          expect(docUpdateRecordsReply.status.code).toBe(202);

          // Bob tries and fails to create a new record
          const bobDocRecord = await TestDataGenerator.generateRecordsWrite({
            author     : bob,
            recipient  : bob.did,
            module     : moduleDefinition.module,
            modulePath : 'doc'
          });
          const bobDocRecordsReply = await dwn.processMessage(alice.did, bobDocRecord.message, { dataStream: bobDocRecord.dataStream });
          expect(bobDocRecordsReply.status.code).toBe(401);
          expect(bobDocRecordsReply.status.detail).toContain(DwnErrorCode.ModuleAuthorizationActionNotAllowed);
        });

        describe('recipient rules', () => {
          it('should allow write with ancestor recipient rule', async () => {
            // scenario: VC issuer writes into Alice's DWN an asynchronous credential response upon receiving Alice's credential application
            //           Carol tries to write a credential response but is rejected

            const moduleDefinition = credentialIssuanceModuleDefinition;
            const credentialApplicationSchema = moduleDefinition.types.credentialApplication.schema;
            const credentialResponseSchema = moduleDefinition.types.credentialResponse.schema;

            const alice = await TestDataGenerator.generatePersona();
            const vcIssuer = await TestDataGenerator.generatePersona();
            const carol = await TestDataGenerator.generatePersona();

            const modulesConfig = await TestDataGenerator.generateModulesConfigure({
              author: alice,
              moduleDefinition
            });

            // setting up a stub DID resolver
            TestStubGenerator.stubDidResolver(didResolver, [alice, vcIssuer, carol]);

            const modulesConfigureReply = await dwn.processMessage(alice.did, modulesConfig.message);
            expect(modulesConfigureReply.status.code).toBe(202);

            // write a credential application to Alice's DWN to simulate that she has sent a credential application to a VC issuer
            const encodedCredentialApplication = new TextEncoder().encode('credential application data');
            const credentialApplication = await TestDataGenerator.generateRecordsWrite({
              author     : alice,
              recipient  : vcIssuer.did,
              module     : moduleDefinition.module,
              modulePath : 'credentialApplication', // this comes from `types` in module definition
              schema     : credentialApplicationSchema,
              dataFormat : moduleDefinition.types.credentialApplication.dataFormats[0],
              data       : encodedCredentialApplication
            });

            const credentialApplicationReply = await dwn.processMessage(
              alice.did,
              credentialApplication.message,
              { dataStream: credentialApplication.dataStream }
            );
            expect(credentialApplicationReply.status.code).toBe(202);

            // generate a credential application response message from VC issuer
            const encodedCredentialResponse = new TextEncoder().encode('credential response data');
            const credentialResponse = await TestDataGenerator.generateRecordsWrite(
              {
                author          : vcIssuer,
                recipient       : alice.did,
                module          : moduleDefinition.module,
                modulePath      : 'credentialApplication/credentialResponse', // this comes from `types` in module definition
                parentContextId : credentialApplication.message.contextId,
                schema          : credentialResponseSchema,
                dataFormat      : moduleDefinition.types.credentialResponse.dataFormats[0],
                data            : encodedCredentialResponse
              }
            );

            const credentialResponseReply =
              await dwn.processMessage(alice.did, credentialResponse.message, { dataStream: credentialResponse.dataStream });
            expect(credentialResponseReply.status.code).toBe(202);

            // verify VC issuer's message got written to the DB
            const messageDataForQueryingCredentialResponse = await TestDataGenerator.generateRecordsQuery({
              author : alice,
              filter : { recordId: credentialResponse.message.recordId }
            });
            const applicationResponseQueryReply = await dwn.processMessage(alice.did, messageDataForQueryingCredentialResponse.message);
            expect(applicationResponseQueryReply.status.code).toBe(200);
            expect(applicationResponseQueryReply.entries).toHaveLength(1);
            expect(applicationResponseQueryReply.entries![0].encodedData)
              .toBe(base64url.baseEncode(encodedCredentialResponse));
          });

          it('should allow co-update with ancestor recipient rule', async () => {
            // scenario: Alice creates a post with Bob as recipient. Alice adds a `post/tag` to the post. Bob is able to update
            //           the `post/tag` because he is recipient of the post. Bob is not able to create a new `post/tag`.

            const alice = await TestDataGenerator.generateDidKeyPersona();
            const bob = await TestDataGenerator.generateDidKeyPersona();

            const moduleDefinition = recipientCanModule;

            const modulesConfig = await TestDataGenerator.generateModulesConfigure({
              author: alice,
              moduleDefinition
            });
            const modulesConfigureReply = await dwn.processMessage(alice.did, modulesConfig.message);
            expect(modulesConfigureReply.status.code).toBe(202);

            // Alice creates a post with Bob as recipient
            const docRecord = await TestDataGenerator.generateRecordsWrite({
              author     : alice,
              recipient  : bob.did,
              module     : moduleDefinition.module,
              modulePath : 'post'
            });
            const docRecordsReply = await dwn.processMessage(alice.did, docRecord.message, { dataStream: docRecord.dataStream });
            expect(docRecordsReply.status.code).toBe(202);

            // Alice creates a post/tag
            const tagRecord = await TestDataGenerator.generateRecordsWrite({
              author          : alice,
              recipient       : alice.did,
              module          : moduleDefinition.module,
              modulePath      : 'post/tag',
              parentContextId : docRecord.message.contextId!,
            });
            const tagRecordsReply = await dwn.processMessage(alice.did, tagRecord.message, { dataStream: tagRecord.dataStream });
            expect(tagRecordsReply.status.code).toBe(202);

            // Bob updates Alice's post
            const bobsData = await TestDataGenerator.randomBytes(10);
            const tagUpdateRecord = await TestDataGenerator.generateFromRecordsWrite({
              author        : bob,
              existingWrite : tagRecord.recordsWrite,
              data          : bobsData
            });
            const tagUpdateRecordsReply = await dwn.processMessage(alice.did, tagUpdateRecord.message, { dataStream: tagUpdateRecord.dataStream });
            expect(tagUpdateRecordsReply.status.code).toBe(202);

            // Bob tries and fails to create a new record
            const bobTagRecord = await TestDataGenerator.generateRecordsWrite({
              author          : bob,
              recipient       : bob.did,
              module          : moduleDefinition.module,
              modulePath      : 'post/tag',
              parentContextId : docRecord.message.contextId!,
            });
            const bobTagRecordsReply = await dwn.processMessage(alice.did, bobTagRecord.message, { dataStream: bobTagRecord.dataStream });
            expect(bobTagRecordsReply.status.code).toBe(401);
            expect(bobTagRecordsReply.status.detail).toContain(DwnErrorCode.ModuleAuthorizationActionNotAllowed);
          });

          it('should allow co-update with direct recipient rule', async () => {
            // scenario:
            // Alice creates a 'post' with Bob as recipient.
            // Bob is able to update the 'post' because he was recipient of it.
            // Carol is not able to update it.

            const moduleDefinition = recipientCanModule as ModuleDefinition;
            const alice = await TestDataGenerator.generatePersona();
            const bob = await TestDataGenerator.generatePersona();
            const carol = await TestDataGenerator.generatePersona();

            const modulesConfig = await TestDataGenerator.generateModulesConfigure({
              author: alice,
              moduleDefinition
            });

            // setting up a stub DID resolver
            TestStubGenerator.stubDidResolver(didResolver, [alice, bob, carol]);

            const modulesConfigureReply = await dwn.processMessage(alice.did, modulesConfig.message);
            expect(modulesConfigureReply.status.code).toBe(202);

            // Alice creates a 'post' with Bob as recipient
            const recordsWrite = await TestDataGenerator.generateRecordsWrite({
              author     : alice,
              recipient  : bob.did,
              module     : moduleDefinition.module,
              modulePath : 'post',
            });
            const recordsWriteReply = await dwn.processMessage(alice.did, recordsWrite.message, { dataStream: recordsWrite.dataStream });
            expect(recordsWriteReply.status.code).toBe(202);

            // Carol is unable to update the 'post'
            const carolRecordsWrite = await TestDataGenerator.generateFromRecordsWrite({
              author        : carol,
              existingWrite : recordsWrite.recordsWrite
            });
            const carolRecordsWriteReply = await dwn.processMessage(alice.did, carolRecordsWrite.message);
            expect(carolRecordsWriteReply.status.code).toBe(401);
            expect(carolRecordsWriteReply.status.detail).toContain(DwnErrorCode.ModuleAuthorizationActionNotAllowed);

            // Bob is able to update the post
            const bobRecordsWrite = await TestDataGenerator.generateFromRecordsWrite({
              author        : bob,
              existingWrite : recordsWrite.recordsWrite,
            });
            const bobRecordsWriteReply = await dwn.processMessage(alice.did, bobRecordsWrite.message, { dataStream: bobRecordsWrite.dataStream });
            expect(bobRecordsWriteReply.status.code).toBe(202);
          });
        });

        describe('author action rules', () => {
          it('allow author to write with ancestor author rule and block non-authors', async () => {
            // scenario: Alice posts an image on the social media module to Bob's, then she adds a caption
            //           AliceImposter attempts to post add a caption to Alice's image, but is blocked
            const moduleDefinition = socialMediaModuleDefinition;

            const alice = await TestDataGenerator.generatePersona();
            const aliceImposter = await TestDataGenerator.generatePersona();
            const bob = await TestDataGenerator.generatePersona();

            // setting up a stub DID resolver
            TestStubGenerator.stubDidResolver(didResolver, [alice, aliceImposter, bob]);

            // Install social-media module
            const modulesConfig = await TestDataGenerator.generateModulesConfigure({
              author: bob,
              moduleDefinition
            });
            const modulesConfigureReply = await dwn.processMessage(bob.did, modulesConfig.message);
            expect(modulesConfigureReply.status.code).toBe(202);

            // Alice writes image to bob's DWN
            const encodedImage = new TextEncoder().encode('cafe-aesthetic.jpg');
            const imageRecordsWrite = await TestDataGenerator.generateRecordsWrite({
              author     : alice,
              module     : moduleDefinition.module,
              modulePath : 'image', // this comes from `types` in module definition
              schema     : moduleDefinition.types.image.schema,
              dataFormat : moduleDefinition.types.image.dataFormats[0],
              data       : encodedImage
            });
            const imageReply = await dwn.processMessage(bob.did, imageRecordsWrite.message, { dataStream: imageRecordsWrite.dataStream });
            expect(imageReply.status.code).toBe(202);

            // AliceImposter attempts and fails to caption Alice's image
            const encodedCaptionImposter = new TextEncoder().encode('bad vibes! >:(');
            const captionImposter = await TestDataGenerator.generateRecordsWrite({
              author          : aliceImposter,
              module          : moduleDefinition.module,
              modulePath      : 'image/caption', // this comes from `types` in module definition
              schema          : moduleDefinition.types.caption.schema,
              dataFormat      : moduleDefinition.types.caption.dataFormats[0],
              parentContextId : imageRecordsWrite.recordsWrite.message.contextId,
              data            : encodedCaptionImposter
            });
            const captionReply = await dwn.processMessage(bob.did, captionImposter.message, { dataStream: captionImposter.dataStream });
            expect(captionReply.status.code).toBe(401);
            expect(captionReply.status.detail).toContain(DwnErrorCode.ModuleAuthorizationActionNotAllowed);

            // Alice is able to add a caption to her image
            const encodedCaption = new TextEncoder().encode('coffee and work vibes!');
            const captionRecordsWrite = await TestDataGenerator.generateRecordsWrite({
              author          : alice,
              module          : moduleDefinition.module,
              modulePath      : 'image/caption',
              schema          : moduleDefinition.types.caption.schema,
              dataFormat      : moduleDefinition.types.caption.dataFormats[0],
              parentContextId : imageRecordsWrite.recordsWrite.message.contextId,
              data            : encodedCaption
            });
            const captionResponse = await dwn.processMessage(bob.did, captionRecordsWrite.message, { dataStream: captionRecordsWrite.dataStream });
            expect(captionResponse.status.code).toBe(202);

            // Verify Alice's caption got written to the DB
            const messageDataForQueryingCaptionResponse = await TestDataGenerator.generateRecordsQuery({
              author : alice,
              filter : { recordId: captionRecordsWrite.message.recordId }
            });
            const applicationResponseQueryReply = await dwn.processMessage(bob.did, messageDataForQueryingCaptionResponse.message);
            expect(applicationResponseQueryReply.status.code).toBe(200);
            expect(applicationResponseQueryReply.entries).toHaveLength(1);
            expect(applicationResponseQueryReply.entries![0].encodedData)
              .toBe(base64url.baseEncode(encodedCaption));
          });

          it('should allow co-update with ancestor author rule', async () => {
            // scenario: Bob authors a post on Alice's DWN. Alice adds a comment to the post. Bob is able to update the comment,
            //           since he authored the post.

            const alice = await TestDataGenerator.generateDidKeyPersona();
            const bob = await TestDataGenerator.generateDidKeyPersona();

            const moduleDefinition = authorCanModuleDefinition;

            const modulesConfig = await TestDataGenerator.generateModulesConfigure({
              author: alice,
              moduleDefinition
            });
            const modulesConfigureReply = await dwn.processMessage(alice.did, modulesConfig.message);
            expect(modulesConfigureReply.status.code).toBe(202);

            // Bob creates a post
            const postRecord = await TestDataGenerator.generateRecordsWrite({
              author     : bob,
              recipient  : bob.did,
              module     : moduleDefinition.module,
              modulePath : 'post'
            });
            const postRecordsReply = await dwn.processMessage(alice.did, postRecord.message, { dataStream: postRecord.dataStream });
            expect(postRecordsReply.status.code).toBe(202);

            // Alice creates a post/comment
            const commentRecord = await TestDataGenerator.generateRecordsWrite({
              author          : alice,
              recipient       : alice.did,
              module          : moduleDefinition.module,
              modulePath      : 'post/comment',
              parentContextId : postRecord.message.contextId!,
            });
            const commentRecordsReply = await dwn.processMessage(alice.did, commentRecord.message, { dataStream: commentRecord.dataStream });
            expect(commentRecordsReply.status.code).toBe(202);

            // Bob updates Alice's comment
            const bobsData = await TestDataGenerator.randomBytes(10);
            const postUpdateRecord = await TestDataGenerator.generateFromRecordsWrite({
              author        : alice,
              existingWrite : commentRecord.recordsWrite,
              data          : bobsData
            });
            const commentUpdateRecordsReply =
              await dwn.processMessage(alice.did, postUpdateRecord.message, { dataStream: postUpdateRecord.dataStream });
            expect(commentUpdateRecordsReply.status.code).toBe(202);

            // Bob tries and fails to create a new comment
            const bobPostRecord = await TestDataGenerator.generateRecordsWrite({
              author          : bob,
              recipient       : bob.did,
              module          : moduleDefinition.module,
              modulePath      : 'post/comment',
              parentContextId : postRecord.message.contextId!,
            });
            const bobPostRecordsReply = await dwn.processMessage(alice.did, bobPostRecord.message, { dataStream: bobPostRecord.dataStream });
            expect(bobPostRecordsReply.status.code).toBe(401);
            expect(bobPostRecordsReply.status.detail).toContain(DwnErrorCode.ModuleAuthorizationActionNotAllowed);
          });
        });

        describe('role rules', () => {
          describe('write root-level role records', () => {
            it('allows a root-level role record with unique recipient to be created and updated', async () => {
              // scenario: Alice adds Bob to the 'friend' role. Then she updates the 'friend' record.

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

              // Alice updates Bob's 'friend' record
              const updateFriendRecord = await TestDataGenerator.generateFromRecordsWrite({
                author        : alice,
                existingWrite : friendRoleRecord.recordsWrite,
              });
              const updateFriendReply =
                await dwn.processMessage(alice.did, updateFriendRecord.message, { dataStream: updateFriendRecord.dataStream });
              expect(updateFriendReply.status.code).toBe(202);
            });

            it('should reject role RecordsWrite if recipient is undefined', async () => {
              // scenario: Alice writes a root-level role record with no recipient and it is rejected

              const alice = await TestDataGenerator.generateDidKeyPersona();

              const moduleDefinition = friendRoleModuleDefinition;

              const modulesConfig = await TestDataGenerator.generateModulesConfigure({
                author: alice,
                moduleDefinition
              });
              const modulesConfigureReply = await dwn.processMessage(alice.did, modulesConfig.message);
              expect(modulesConfigureReply.status.code).toBe(202);

              // Alice writes a 'friend' root-level role record with no recipient
              const friendRoleRecord = await TestDataGenerator.generateRecordsWrite({
                author     : alice,
                module     : moduleDefinition.module,
                modulePath : 'friend',
                data       : new TextEncoder().encode('Bob is my friend'),
              });
              const friendRoleReply = await dwn.processMessage(alice.did, friendRoleRecord.message, { dataStream: friendRoleRecord.dataStream });
              expect(friendRoleReply.status.code).toBe(400);
              expect(friendRoleReply.status.detail).toContain(DwnErrorCode.ModuleAuthorizationRoleMissingRecipient);
            });

            it('should allow a new root-level role record to be created for the same recipient if their old one was deleted', async () => {
              // scenario: Alice adds Bob to the 'friend' role, then deletes the role. Alice writes a new record adding Bob as a 'friend' again.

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

              // Alice deletes Bob's 'friend' role record
              const deleteFriend = await TestDataGenerator.generateRecordsDelete({
                author   : alice,
                recordId : friendRoleRecord.message.recordId,
              });
              const deleteFriendReply = await dwn.processMessage(alice.did, deleteFriend.message);
              expect(deleteFriendReply.status.code).toBe(202);

              // Alice writes a new record adding Bob as a 'friend' again
              const duplicateFriendRecord = await TestDataGenerator.generateRecordsWrite({
                author     : alice,
                recipient  : bob.did,
                module     : moduleDefinition.module,
                modulePath : 'friend',
                data       : new TextEncoder().encode('Bob is still my friend'),
              });
              const duplicateFriendReply =
                await dwn.processMessage(alice.did, duplicateFriendRecord.message, { dataStream: duplicateFriendRecord.dataStream });
              expect(duplicateFriendReply.status.code).toBe(202);
            });
          });

          describe('write context role records', () => {
            it('can authorized a create or update RecordsWrite using the invoked a context role', async () => {
              // scenario: Alice creates a thread and adds Bob to the 'thread/participant' role. Then she updates Bob's role record.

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
                recipient  : bob.did,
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

              // Alice updates Bob's role record
              const participantUpdateRecord = await TestDataGenerator.generateFromRecordsWrite({
                author        : alice,
                existingWrite : participantRecord.recordsWrite,
              });
              const participantUpdateRecordReply =
                await dwn.processMessage(alice.did, participantUpdateRecord.message, { dataStream: participantUpdateRecord.dataStream });
              expect(participantUpdateRecordReply.status.code).toBe(202);
            });

            it('can create the same role under different contexts', async () => {
              // scenario: Alice creates a thread and adds Bob to the 'thread/participant' role. Alice repeats the steps with a new thread.

              const alice = await TestDataGenerator.generateDidKeyPersona();
              const bob = await TestDataGenerator.generateDidKeyPersona();

              const moduleDefinition = threadRoleModuleDefinition;

              const modulesConfig = await TestDataGenerator.generateModulesConfigure({
                author: alice,
                moduleDefinition
              });
              const modulesConfigureReply = await dwn.processMessage(alice.did, modulesConfig.message);
              expect(modulesConfigureReply.status.code).toBe(202);

              // Alice creates the first thread
              const threadRecord1 = await TestDataGenerator.generateRecordsWrite({
                author     : alice,
                recipient  : bob.did,
                module     : moduleDefinition.module,
                modulePath : 'thread'
              });
              const threadRecordReply1 = await dwn.processMessage(alice.did, threadRecord1.message, { dataStream: threadRecord1.dataStream });
              expect(threadRecordReply1.status.code).toBe(202);

              // Alice adds Bob as a 'thread/participant' to the first thread
              const participantRecord1 = await TestDataGenerator.generateRecordsWrite({
                author          : alice,
                recipient       : bob.did,
                module          : moduleDefinition.module,
                modulePath      : 'thread/participant',
                parentContextId : threadRecord1.message.contextId,
              });
              const participantRecordReply1 =
                await dwn.processMessage(alice.did, participantRecord1.message, { dataStream: participantRecord1.dataStream });
              expect(participantRecordReply1.status.code).toBe(202);

              // Alice creates a second thread
              const threadRecord2 = await TestDataGenerator.generateRecordsWrite({
                author     : alice,
                recipient  : bob.did,
                module     : moduleDefinition.module,
                modulePath : 'thread'
              });
              const threadRecordReply2 = await dwn.processMessage(alice.did, threadRecord2.message, { dataStream: threadRecord2.dataStream });
              expect(threadRecordReply2.status.code).toBe(202);

              // Alice adds Bob as a 'thread/participant' to the second thread
              const participantRecord2 = await TestDataGenerator.generateRecordsWrite({
                author          : alice,
                recipient       : bob.did,
                module          : moduleDefinition.module,
                modulePath      : 'thread/participant',
                parentContextId : threadRecord2.message.contextId,
              });
              const participantRecordReply2 =
                await dwn.processMessage(alice.did, participantRecord2.message, { dataStream: participantRecord2.dataStream });
              expect(participantRecordReply2.status.code).toBe(202);
            });

            it('rejects writes to a $role record if there already exists one in the same context', async () => {
              // scenario: Alice creates a thread and adds Bob to the 'thread/participant' role. She adds Bob to the role second time and fails

              const alice = await TestDataGenerator.generateDidKeyPersona();
              const bob = await TestDataGenerator.generateDidKeyPersona();

              const moduleDefinition = threadRoleModuleDefinition;

              const modulesConfig = await TestDataGenerator.generateModulesConfigure({
                author: alice,
                moduleDefinition
              });
              const modulesConfigureReply = await dwn.processMessage(alice.did, modulesConfig.message);
              expect(modulesConfigureReply.status.code).toBe(202);

              // Alice creates the first thread
              const threadRecord = await TestDataGenerator.generateRecordsWrite({
                author     : alice,
                recipient  : bob.did,
                module     : moduleDefinition.module,
                modulePath : 'thread'
              });
              const threadRecordReply = await dwn.processMessage(alice.did, threadRecord.message, { dataStream: threadRecord.dataStream });
              expect(threadRecordReply.status.code).toBe(202);

              // Alice adds Bob as a 'thread/participant' to the thread
              const participantRecord1 = await TestDataGenerator.generateRecordsWrite({
                author          : alice,
                recipient       : bob.did,
                module          : moduleDefinition.module,
                modulePath      : 'thread/participant',
                parentContextId : threadRecord.message.contextId,
              });
              const participantRecordReply1 =
                await dwn.processMessage(alice.did, participantRecord1.message, { dataStream: participantRecord1.dataStream });
              expect(participantRecordReply1.status.code).toBe(202);

              // Alice adds Bob as a 'thread/participant' again to the same thread
              const participantRecord2 = await TestDataGenerator.generateRecordsWrite({
                author          : alice,
                recipient       : bob.did,
                module          : moduleDefinition.module,
                modulePath      : 'thread/participant',
                parentContextId : threadRecord.message.contextId,
              });
              const participantRecordReply2 =
                await dwn.processMessage(alice.did, participantRecord2.message, { dataStream: participantRecord2.dataStream });
              expect(participantRecordReply2.status.code).toBe(400);
              expect(participantRecordReply2.status.detail).toContain(DwnErrorCode.ModuleAuthorizationDuplicateRoleRecipient);
            });

            it('allows a new context role record to be created for the same recipient in the same context if their old one was deleted', async () => {
              // scenario: Alice creates a thread and adds Bob to the 'thread/participant' role. She deletes the role and then adds a new one.

              const alice = await TestDataGenerator.generateDidKeyPersona();
              const bob = await TestDataGenerator.generateDidKeyPersona();

              const moduleDefinition = threadRoleModuleDefinition;

              const modulesConfig = await TestDataGenerator.generateModulesConfigure({
                author: alice,
                moduleDefinition
              });
              const modulesConfigureReply = await dwn.processMessage(alice.did, modulesConfig.message);
              expect(modulesConfigureReply.status.code).toBe(202);

              // Alice creates the first thread
              const threadRecord = await TestDataGenerator.generateRecordsWrite({
                author     : alice,
                recipient  : bob.did,
                module     : moduleDefinition.module,
                modulePath : 'thread'
              });
              const threadRecordReply = await dwn.processMessage(alice.did, threadRecord.message, { dataStream: threadRecord.dataStream });
              expect(threadRecordReply.status.code).toBe(202);

              // Alice adds Bob as a 'thread/participant' to the thread
              const participantRecord1 = await TestDataGenerator.generateRecordsWrite({
                author          : alice,
                recipient       : bob.did,
                module          : moduleDefinition.module,
                modulePath      : 'thread/participant',
                parentContextId : threadRecord.message.contextId,
              });
              const participantRecordReply1 =
                await dwn.processMessage(alice.did, participantRecord1.message, { dataStream: participantRecord1.dataStream });
              expect(participantRecordReply1.status.code).toBe(202);

              // Alice deletes the participant record
              const participantDelete = await TestDataGenerator.generateRecordsDelete({
                author   : alice,
                recordId : participantRecord1.message.recordId,
              });
              const participantDeleteReply = await dwn.processMessage(alice.did, participantDelete.message);
              expect(participantDeleteReply.status.code).toBe(202);

              // Alice creates a new 'thread/participant' record
              const participantRecord2 = await TestDataGenerator.generateRecordsWrite({
                author          : alice,
                recipient       : bob.did,
                module          : moduleDefinition.module,
                modulePath      : 'thread/participant',
                parentContextId : threadRecord.message.contextId,
              });
              const participantRecordReply2 =
                await dwn.processMessage(alice.did, participantRecord2.message, { dataStream: participantRecord2.dataStream });
              expect(participantRecordReply2.status.code).toBe(202);
            });
          });

          describe('role based writes', () => {
            it('uses a root-level role to authorize a write', async () => {
              // scenario: Alice gives Bob a friend role. Bob invokes his
              //           friend role in order to write a chat message

              const alice = await TestDataGenerator.generateDidKeyPersona();
              const bob = await TestDataGenerator.generateDidKeyPersona();

              const moduleDefinition = friendRoleModuleDefinition;

              const modulesConfig = await TestDataGenerator.generateModulesConfigure({
                author: alice,
                moduleDefinition
              });
              const modulesConfigureReply = await dwn.processMessage(alice.did, modulesConfig.message);
              expect(modulesConfigureReply.status.code).toBe(202);

              // Alice writes a 'friend' $root-level role record with Bob as recipient
              const friendRoleRecord = await TestDataGenerator.generateRecordsWrite({
                author     : alice,
                recipient  : bob.did,
                module     : moduleDefinition.module,
                modulePath : 'friend',
                data       : new TextEncoder().encode('Bob is my friend'),
              });
              const friendRoleReply = await dwn.processMessage(alice.did, friendRoleRecord.message, { dataStream: friendRoleRecord.dataStream });
              expect(friendRoleReply.status.code).toBe(202);

              // Bob writes a 'chat' record
              const chatRecord = await TestDataGenerator.generateRecordsWrite({
                author     : bob,
                recipient  : alice.did,
                module     : moduleDefinition.module,
                modulePath : 'chat',
                data       : new TextEncoder().encode('Bob can write this cuz he is Alices friend'),
                moduleRole : 'friend'
              });
              const chatReply = await dwn.processMessage(alice.did, chatRecord.message, { dataStream: chatRecord.dataStream });
              expect(chatReply.status.code).toBe(202);
            });

            it('allows an owner delegate to issue a role that its recipient can invoke', async () => {
              const alice = await TestDataGenerator.generateDidKeyPersona();
              const bob = await TestDataGenerator.generateDidKeyPersona();
              const device = await TestDataGenerator.generateDidKeyPersona();
              const moduleDefinition: ModuleDefinition = {
                module    : 'http://delegated-role-issuance.xyz',
                published : false,
                types     : {
                  member : { schema: 'http://member-schema', dataFormats: ['application/json'] },
                  note   : { schema: 'http://note-schema', dataFormats: ['text/plain'] },
                },
                structure: {
                  member : { $role: true },
                  note   : { $actions: [{ role: 'member', can: ['create'] }] },
                },
              };
              const modulesConfig = await TestDataGenerator.generateModulesConfigure({
                author: alice,
                moduleDefinition,
              });
              expect((await dwn.processMessage(alice.did, modulesConfig.message)).status.code).toBe(202);

              const grant = await TestDataGenerator.generateGrantCreate({
                author    : alice,
                delegated : true,
                grantedTo : device,
                scope     : {
                  interface  : DwnInterfaceName.Records,
                  method     : DwnMethodName.Write,
                  module     : moduleDefinition.module,
                  modulePath : 'member',
                },
              });
              expect((await dwn.processMessage(
                alice.did,
                grant.message,
                { dataStream: grant.dataStream }
              )).status.code).toBe(202);

              const roleData = Encoder.stringToBytes('bob is a member');
              const roleRecord = await RecordsWrite.create({
                data           : roleData,
                dataFormat     : 'application/json',
                delegatedGrant : grant.dataEncodedMessage,
                module         : moduleDefinition.module,
                modulePath     : 'member',
                recipient      : bob.did,
                schema         : 'http://member-schema',
                signer         : Jws.createSigner(device),
              });
              expect((await dwn.processMessage(
                alice.did,
                roleRecord.message,
                { dataStream: DataStream.fromBytes(roleData) }
              )).status.code).toBe(202);

              const note = await TestDataGenerator.generateRecordsWrite({
                author     : bob,
                dataFormat : 'text/plain',
                module     : moduleDefinition.module,
                modulePath : 'note',
                moduleRole : 'member',
                schema     : 'http://note-schema',
              });
              expect((await dwn.processMessage(
                alice.did,
                note.message,
                { dataStream: note.dataStream }
              )).status.code).toBe(202);
            });

            it('uses a root-level role to authorize a co-update', async () => {
              // scenario: Alice gives Bob a admin role. Bob invokes his
              //           admin role in order to update a chat message that Alice wrote

              const alice = await TestDataGenerator.generateDidKeyPersona();
              const bob = await TestDataGenerator.generateDidKeyPersona();

              const moduleDefinition = friendRoleModuleDefinition;

              const modulesConfig = await TestDataGenerator.generateModulesConfigure({
                author: alice,
                moduleDefinition
              });
              const modulesConfigureReply = await dwn.processMessage(alice.did, modulesConfig.message);
              expect(modulesConfigureReply.status.code).toBe(202);

              // Alice writes a 'admin' root-level role record with Bob as recipient
              const friendRoleRecord = await TestDataGenerator.generateRecordsWrite({
                author     : alice,
                recipient  : bob.did,
                module     : moduleDefinition.module,
                modulePath : 'admin',
                data       : new TextEncoder().encode('Bob is my friend'),
              });
              const friendRoleReply = await dwn.processMessage(alice.did, friendRoleRecord.message, { dataStream: friendRoleRecord.dataStream });
              expect(friendRoleReply.status.code).toBe(202);

              // Alice creates a 'chat' record
              const chatRecord = await TestDataGenerator.generateRecordsWrite({
                author     : alice,
                recipient  : alice.did,
                module     : moduleDefinition.module,
                modulePath : 'chat',
                data       : new TextEncoder().encode('Bob can write this cuz he is Alices friend'),
              });
              const chatReply = await dwn.processMessage(alice.did, chatRecord.message, { dataStream: chatRecord.dataStream });
              expect(chatReply.status.code).toBe(202);

              // Bob invokes his admin role to update the 'chat' record
              const chatUpdateRecord = await TestDataGenerator.generateFromRecordsWrite({
                author        : bob,
                existingWrite : chatRecord.recordsWrite,
                moduleRole    : 'admin',
              });
              const chatUpdateReply = await dwn.processMessage(alice.did, chatUpdateRecord.message, { dataStream: chatUpdateRecord.dataStream });
              expect(chatUpdateReply.status.code).toBe(202);
            });

            it('rejects root-level role authorized writes if the moduleRole is not a valid module path to an active role record', async () => {
              // scenario: Bob tries to invoke the 'chat' role to write to Alice's DWN, but 'chat' is not a role.

              const alice = await TestDataGenerator.generateDidKeyPersona();
              const bob = await TestDataGenerator.generateDidKeyPersona();

              const moduleDefinition = friendRoleModuleDefinition;

              const modulesConfig = await TestDataGenerator.generateModulesConfigure({
                author: alice,
                moduleDefinition
              });
              const modulesConfigureReply = await dwn.processMessage(alice.did, modulesConfig.message);
              expect(modulesConfigureReply.status.code).toBe(202);

              // Alice writes a 'chat' record with Bob as recipient
              const chatRecord = await TestDataGenerator.generateRecordsWrite({
                author     : alice,
                recipient  : bob.did,
                module     : moduleDefinition.module,
                modulePath : 'chat',
                data       : new TextEncoder().encode('Blah blah blah'),
              });
              const chatReply = await dwn.processMessage(alice.did, chatRecord.message, { dataStream: chatRecord.dataStream });
              expect(chatReply.status.code).toBe(202);

              // Bob tries to invoke a 'chat' role but 'chat' is not a role
              const writeChatRecord = await TestDataGenerator.generateRecordsWrite({
                author     : bob,
                recipient  : bob.did,
                module     : moduleDefinition.module,
                modulePath : 'chat',
                data       : new TextEncoder().encode('Blah blah blah'),
                moduleRole : 'chat',
              });
              const chatReadReply = await dwn.processMessage(alice.did, writeChatRecord.message, { dataStream: writeChatRecord.dataStream });
              expect(chatReadReply.status.code).toBe(401);
              expect(chatReadReply.status.detail).toContain(DwnErrorCode.ModuleAuthorizationNotARole);
            });

            it('rejects root-level role authorized writes if there is no active role for the recipient', async () => {
              // scenario: Bob tries to invoke a role to write, but he has not been given one.

              const alice = await TestDataGenerator.generateDidKeyPersona();
              const bob = await TestDataGenerator.generateDidKeyPersona();

              const moduleDefinition = friendRoleModuleDefinition;

              const modulesConfig = await TestDataGenerator.generateModulesConfigure({
                author: alice,
                moduleDefinition
              });
              const modulesConfigureReply = await dwn.processMessage(alice.did, modulesConfig.message);
              expect(modulesConfigureReply.status.code).toBe(202);

              // Bob writes a 'chat' record invoking a friend role that he does not have
              const chatRecord = await TestDataGenerator.generateRecordsWrite({
                author     : bob,
                recipient  : bob.did,
                module     : moduleDefinition.module,
                modulePath : 'chat',
                data       : new TextEncoder().encode('Blah blah blah'),
                moduleRole : 'friend'
              });
              const chatReply = await dwn.processMessage(alice.did, chatRecord.message, { dataStream: chatRecord.dataStream });
              expect(chatReply.status.code).toBe(401);
              expect(chatReply.status.detail).toContain(DwnErrorCode.ModuleAuthorizationMatchingRoleRecordNotFound);
            });

            it('uses a context role to authorize a write', async () => {
              // scenario: Alice creates a thread and adds Bob to the 'thread/participant' role. Bob invokes the record to write in the thread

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
                recipient  : bob.did,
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

              // Bob invokes the role to write to the thread
              const chatRecord = await TestDataGenerator.generateRecordsWrite({
                author          : bob,
                module          : moduleDefinition.module,
                modulePath      : 'thread/chat',
                parentContextId : threadRecord.message.contextId,
                moduleRole      : 'thread/participant'
              });
              const chatRecordReply = await dwn.processMessage(alice.did, chatRecord.message, { dataStream: chatRecord.dataStream });
              expect(chatRecordReply.status.code).toBe(202);
            });

            it('uses a context role to authorize a co-update', async () => {
              // scenario: Alice creates a thread and adds Bob to the 'thread/admin' role.
              //           Bob invokes the record to write in the thread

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
                recipient  : bob.did,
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
                modulePath      : 'thread/admin',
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

              // Bob invokes his admin role to co-update the chat message
              const chatCoUpdateRecord = await TestDataGenerator.generateFromRecordsWrite({
                author        : bob,
                existingWrite : chatRecord.recordsWrite,
                moduleRole    : 'thread/admin',
              });
              const chatUpdateRecordReply =
                await dwn.processMessage(alice.did, chatCoUpdateRecord.message, { dataStream: chatCoUpdateRecord.dataStream });
              expect(chatUpdateRecordReply.status.code).toBe(202);
            });

            it('rejects context role authorized writes if the moduleRole is not a valid module path to an active role record', async () => {
              // scenario: Alice creates a thread and adds Bob as a participant. ALice creates another thread. Bob tries and fails to invoke his
              //           contextRole to write a chat in the second thread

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

              // Bob invokes his role to try to write to the second thread
              const chatRecord = await TestDataGenerator.generateRecordsWrite({
                author          : bob,
                module          : moduleDefinition.module,
                modulePath      : 'thread/chat',
                parentContextId : threadRecord2.message.contextId,
                moduleRole      : 'thread/participant'
              });
              const chatRecordReply = await dwn.processMessage(alice.did, chatRecord.message, { dataStream: chatRecord.dataStream });
              expect(chatRecordReply.status.code).toBe(401);
              expect(chatRecordReply.status.detail).toContain(DwnErrorCode.ModuleAuthorizationMatchingRoleRecordNotFound);
            });

            it('rejects attempts to invoke an invalid path as a moduleRole', async () => {
              // scenario: Bob tries to invoke 'notARealPath' as a moduleRole and fails

              const alice = await TestDataGenerator.generateDidKeyPersona();
              const bob = await TestDataGenerator.generateDidKeyPersona();

              const moduleDefinition = threadRoleModuleDefinition;

              const modulesConfig = await TestDataGenerator.generateModulesConfigure({
                author: alice,
                moduleDefinition
              });
              const modulesConfigureReply = await dwn.processMessage(alice.did, modulesConfig.message);
              expect(modulesConfigureReply.status.code).toBe(202);

              // Bob invokes a fake moduleRole to write
              const fakeRoleInvocation = await TestDataGenerator.generateRecordsWrite({
                author     : bob,
                recipient  : alice.did,
                module     : moduleDefinition.module,
                modulePath : 'thread',
                moduleRole : 'notARealPath',
              });
              const fakeRoleInvocationReply =
                await dwn.processMessage(alice.did, fakeRoleInvocation.message, { dataStream: fakeRoleInvocation.dataStream });
              expect(fakeRoleInvocationReply.status.code).toBe(401);
              expect(fakeRoleInvocationReply.status.detail).toContain(DwnErrorCode.ModuleAuthorizationNotARole);
            });
          });
        });

        it('should allow updating records by the initial author', async () => {
        // scenario: Bob writes into Alice's DWN given Alice's "message" module allow-anyone rule, then modifies the message

          // write a module definition with an allow-anyone rule
          const moduleDefinition = messageModuleDefinition;
          const module = moduleDefinition.module;
          const alice = await TestDataGenerator.generatePersona();
          const bob = await TestDataGenerator.generatePersona();

          const modulesConfig = await TestDataGenerator.generateModulesConfigure({
            author: alice,
            moduleDefinition
          });

          // setting up a stub DID resolver
          TestStubGenerator.stubDidResolver(didResolver, [alice, bob]);

          const modulesConfigureReply = await dwn.processMessage(alice.did, modulesConfig.message);
          expect(modulesConfigureReply.status.code).toBe(202);

          // generate a `RecordsWrite` message from bob
          const bobData = new TextEncoder().encode('message from bob');
          const messageFromBob = await TestDataGenerator.generateRecordsWrite(
            {
              author     : bob,
              module,
              modulePath : 'message', // this comes from `types` in module definition
              schema     : moduleDefinition.types.message.schema,
              dataFormat : moduleDefinition.types.message.dataFormats[0],
              data       : bobData
            }
          );

          const bobWriteReply = await dwn.processMessage(alice.did, messageFromBob.message, { dataStream: messageFromBob.dataStream });
          expect(bobWriteReply.status.code).toBe(202);

          // verify bob's message got written to the DB
          const messageDataForQueryingBobsWrite = await TestDataGenerator.generateRecordsQuery({
            author : alice,
            filter : { recordId: messageFromBob.message.recordId }
          });
          const bobRecordsQueryReply = await dwn.processMessage(alice.did, messageDataForQueryingBobsWrite.message);
          expect(bobRecordsQueryReply.status.code).toBe(200);
          expect(bobRecordsQueryReply.entries).toHaveLength(1);
          expect(bobRecordsQueryReply.entries![0].encodedData).toBe(base64url.baseEncode(bobData));

          // generate a new message from bob updating the existing message
          const updatedMessageBytes = Encoder.stringToBytes('updated message from bob');
          const updatedMessageFromBob = await TestDataGenerator.generateFromRecordsWrite({
            author        : bob,
            existingWrite : messageFromBob.recordsWrite,
            data          : updatedMessageBytes
          });

          const newWriteReply = await dwn.processMessage(alice.did, updatedMessageFromBob.message, { dataStream: updatedMessageFromBob.dataStream });
          expect(newWriteReply.status.code).toBe(202);

          // verify bob's message got written to the DB
          const newRecordQueryReply = await dwn.processMessage(alice.did, messageDataForQueryingBobsWrite.message);
          expect(newRecordQueryReply.status.code).toBe(200);
          expect(newRecordQueryReply.entries).toHaveLength(1);
          expect(newRecordQueryReply.entries![0].encodedData).toBe(Encoder.bytesToBase64Url(updatedMessageBytes));
        });

        it('should disallow overwriting existing records by a different author if author is not authorized to `co-update`', async () => {
          // scenario: Bob writes into Alice's DWN given Alice's "message" module, Carol then attempts to modify the existing message

          // write a module definition with an allow-anyone rule
          const moduleDefinition = messageModuleDefinition;
          const module = moduleDefinition.module;
          const alice = await TestDataGenerator.generatePersona();
          const bob = await TestDataGenerator.generatePersona();
          const carol = await TestDataGenerator.generatePersona();

          const modulesConfig = await TestDataGenerator.generateModulesConfigure({
            author: alice,
            moduleDefinition
          });

          // setting up a stub DID resolver
          TestStubGenerator.stubDidResolver(didResolver, [alice, bob, carol]);

          const modulesConfigureReply = await dwn.processMessage(alice.did, modulesConfig.message);
          expect(modulesConfigureReply.status.code).toBe(202);

          // generate a `RecordsWrite` message from bob
          const bobData = new TextEncoder().encode('data from bob');
          const messageFromBob = await TestDataGenerator.generateRecordsWrite(
            {
              author     : bob,
              module,
              modulePath : 'message', // this comes from `types` in module definition
              schema     : moduleDefinition.types.message.schema,
              dataFormat : moduleDefinition.types.message.dataFormats[0],
              data       : bobData
            }
          );

          const bobWriteReply = await dwn.processMessage(alice.did, messageFromBob.message, { dataStream: messageFromBob.dataStream });
          expect(bobWriteReply.status.code).toBe(202);

          // verify bob's message got written to the DB
          const messageDataForQueryingBobsWrite = await TestDataGenerator.generateRecordsQuery({
            author : alice,
            filter : { recordId: messageFromBob.message.recordId }
          });
          const bobRecordsQueryReply = await dwn.processMessage(alice.did, messageDataForQueryingBobsWrite.message);
          expect(bobRecordsQueryReply.status.code).toBe(200);
          expect(bobRecordsQueryReply.entries).toHaveLength(1);
          expect(bobRecordsQueryReply.entries![0].encodedData).toBe(base64url.baseEncode(bobData));

          // generate a well-formed update from Carol, which should not be allowed/accepted
          const modifiedMessageData = new TextEncoder().encode('modified message by carol');
          const modifiedMessageFromCarol = await TestDataGenerator.generateFromRecordsWrite({
            author        : carol,
            existingWrite : messageFromBob.recordsWrite,
            data          : modifiedMessageData,
          });

          const carolWriteReply =
            await dwn.processMessage(alice.did, modifiedMessageFromCarol.message, { dataStream: modifiedMessageFromCarol.dataStream });
          expect(carolWriteReply.status.code).toBe(401);
          expect(carolWriteReply.status.detail).toContain(DwnErrorCode.ModuleAuthorizationActionNotAllowed);
        });

        it('should not allow to change immutable recipient', async () => {
        // scenario: Bob writes into Alice's DWN given Alice's "message" module allow-anyone rule, then tries to modify immutable recipient

          // NOTE: no need to test the same for parent, module, and contextId
          // because changing them will result in other error conditions

          // write a module definition with an allow-anyone rule
          const moduleDefinition = messageModuleDefinition;
          const module = moduleDefinition.module;
          const alice = await TestDataGenerator.generatePersona();
          const bob = await TestDataGenerator.generatePersona();

          const modulesConfig = await TestDataGenerator.generateModulesConfigure({
            author: alice,
            moduleDefinition
          });

          // setting up a stub DID resolver
          TestStubGenerator.stubDidResolver(didResolver, [alice, bob]);

          const modulesConfigureReply = await dwn.processMessage(alice.did, modulesConfig.message);
          expect(modulesConfigureReply.status.code).toBe(202);

          // generate a `RecordsWrite` message from bob
          const bobData = new TextEncoder().encode('message from bob');
          const messageFromBob = await TestDataGenerator.generateRecordsWrite(
            {
              author     : bob,
              module,
              modulePath : 'message', // this comes from `types` in module definition
              schema     : moduleDefinition.types.message.schema,
              dataFormat : moduleDefinition.types.message.dataFormats[0],
              data       : bobData
            }
          );

          const bobWriteReply = await dwn.processMessage(alice.did, messageFromBob.message, { dataStream: messageFromBob.dataStream });
          expect(bobWriteReply.status.code).toBe(202);

          // verify bob's message got written to the DB
          const messageDataForQueryingBobsWrite = await TestDataGenerator.generateRecordsQuery({
            author : alice,
            filter : { recordId: messageFromBob.message.recordId }
          });
          const bobRecordsQueryReply = await dwn.processMessage(alice.did, messageDataForQueryingBobsWrite.message);
          expect(bobRecordsQueryReply.status.code).toBe(200);
          expect(bobRecordsQueryReply.entries).toHaveLength(1);
          expect(bobRecordsQueryReply.entries![0].encodedData).toBe(base64url.baseEncode(bobData));

          // generate a new message from bob changing immutable recipient
          const updatedMessageFromBob = await TestDataGenerator.generateRecordsWrite(
            {
              author      : bob,
              dateCreated : messageFromBob.message.descriptor.dateCreated,
              module,
              modulePath  : 'message', // this comes from `types` in module definition
              schema      : moduleDefinition.types.message.schema,
              dataFormat  : moduleDefinition.types.message.dataFormats[0],
              data        : bobData,
              recordId    : messageFromBob.message.recordId,
              recipient   : bob.did // this immutable property was Alice's DID initially
            }
          );

          const newWriteReply = await dwn.processMessage(alice.did, updatedMessageFromBob.message, { dataStream: updatedMessageFromBob.dataStream });
          expect(newWriteReply.status.code).toBe(400);
          expect(newWriteReply.status.detail).toContain('immutable RecordsWrite properties cannot be changed.');
        });

        it('should block unauthorized write with recipient rule', async () => {
        // scenario: fake VC issuer attempts write into Alice's DWN a credential response
        // upon learning the ID of Alice's credential application to actual issuer

          const moduleDefinition = credentialIssuanceModuleDefinition;
          const module = moduleDefinition.module;
          const credentialApplicationSchema = moduleDefinition.types.credentialApplication.schema;
          const credentialResponseSchema = moduleDefinition.types.credentialResponse.schema;

          const alice = await TestDataGenerator.generatePersona();
          const fakeVcIssuer = await TestDataGenerator.generatePersona();

          const modulesConfig = await TestDataGenerator.generateModulesConfigure({
            author: alice,
            moduleDefinition
          });

          // setting up a stub DID resolver
          TestStubGenerator.stubDidResolver(didResolver, [alice, fakeVcIssuer]);

          const modulesConfigureReply = await dwn.processMessage(alice.did, modulesConfig.message);
          expect(modulesConfigureReply.status.code).toBe(202);

          // write a credential application to Alice's DWN to simulate that she has sent a credential application to a VC issuer
          const vcIssuer = await TestDataGenerator.generatePersona();
          const encodedCredentialApplication = new TextEncoder().encode('credential application data');
          const credentialApplication = await TestDataGenerator.generateRecordsWrite({
            author     : alice,
            recipient  : vcIssuer.did,
            module,
            modulePath : 'credentialApplication', // this comes from `types` in module definition
            schema     : credentialApplicationSchema,
            dataFormat : moduleDefinition.types.credentialApplication.dataFormats[0],
            data       : encodedCredentialApplication
          });
          const credentialApplicationContextId = await credentialApplication.recordsWrite.getEntryId();

          const credentialApplicationReply =
            await dwn.processMessage(alice.did, credentialApplication.message, { dataStream: credentialApplication.dataStream });
          expect(credentialApplicationReply.status.code).toBe(202);

          // generate a credential application response message from a fake VC issuer
          const encodedCredentialResponse = new TextEncoder().encode('credential response data');
          const credentialResponse = await TestDataGenerator.generateRecordsWrite(
            {
              author          : fakeVcIssuer,
              recipient       : alice.did,
              module,
              modulePath      : 'credentialApplication/credentialResponse', // this comes from `types` in module definition
              parentContextId : credentialApplicationContextId,
              schema          : credentialResponseSchema,
              dataFormat      : moduleDefinition.types.credentialResponse.dataFormats[0],
              data            : encodedCredentialResponse
            }
          );

          const credentialResponseReply =
            await dwn.processMessage(alice.did, credentialResponse.message, { dataStream: credentialResponse.dataStream });
          expect(credentialResponseReply.status.code).toBe(401);
          expect(credentialResponseReply.status.detail).toContain(DwnErrorCode.ModuleAuthorizationActionNotAllowed);
        });

        it('should fail authorization if module definition cannot be found for a module-based RecordsWrite', async () => {
          const alice = await TestDataGenerator.generateDidKeyPersona();
          const module = 'nonExistentModule';
          const data = Encoder.stringToBytes('any data');
          const credentialApplication = await TestDataGenerator.generateRecordsWrite({
            author     : alice,
            recipient  : alice.did,
            module,
            modulePath : 'credentialApplication/credentialResponse', // this comes from `types` in module definition
            data
          });

          const reply = await dwn.processMessage(alice.did, credentialApplication.message, { dataStream: credentialApplication.dataStream });
          expect(reply.status.code).toBe(400);
          expect(reply.status.detail).toContain('unable to find module definition');
        });

        it('should fail authorization if record schema is incorrect for a module-based RecordsWrite', async () => {
          const alice = await TestDataGenerator.generateDidKeyPersona();

          const moduleDefinition = credentialIssuanceModuleDefinition;
          const module = moduleDefinition.module;
          const moduleConfig = await TestDataGenerator.generateModulesConfigure({
            author: alice,
            moduleDefinition
          });

          const moduleConfigureReply = await dwn.processMessage(alice.did, moduleConfig.message);
          expect(moduleConfigureReply.status.code).toBe(202);

          const data = Encoder.stringToBytes('any data');
          const credentialApplication = await TestDataGenerator.generateRecordsWrite({
            author     : alice,
            recipient  : alice.did,
            module,
            modulePath : 'credentialApplication', // this comes from `types` in module definition
            schema     : 'unexpectedSchema',
            data
          });

          const reply = await dwn.processMessage(alice.did, credentialApplication.message, { dataStream: credentialApplication.dataStream });
          expect(reply.status.code).toBe(400);
          expect(reply.status.detail).toContain(DwnErrorCode.ModuleAuthorizationInvalidSchema);
        });

        it('should fail authorization if given `modulePath` contains an invalid record type', async () => {
          const alice = await TestDataGenerator.generateDidKeyPersona();

          const moduleDefinition = credentialIssuanceModuleDefinition;
          const module = moduleDefinition.module;
          const moduleConfig = await TestDataGenerator.generateModulesConfigure({
            author: alice,
            moduleDefinition
          });

          const moduleConfigureReply = await dwn.processMessage(alice.did, moduleConfig.message);
          expect(moduleConfigureReply.status.code).toBe(202);

          const data = Encoder.stringToBytes('any data');
          const credentialApplication = await TestDataGenerator.generateRecordsWrite({
            author     : alice,
            recipient  : alice.did,
            module,
            modulePath : 'invalidType',
            data
          });

          const reply = await dwn.processMessage(alice.did, credentialApplication.message, { dataStream: credentialApplication.dataStream });
          expect(reply.status.code).toBe(400);
          expect(reply.status.detail).toContain(DwnErrorCode.ModuleAuthorizationInvalidType);
        });

        it('should fail authorization if given `modulePath` is mismatching with actual path', async () => {
          const alice = await TestDataGenerator.generateDidKeyPersona();

          const moduleDefinition = credentialIssuanceModuleDefinition;
          const module = moduleDefinition.module;
          const moduleConfig = await TestDataGenerator.generateModulesConfigure({
            author: alice,
            moduleDefinition,
          });

          const moduleConfigureReply = await dwn.processMessage(alice.did, moduleConfig.message);
          expect(moduleConfigureReply.status.code).toBe(202);

          const data = Encoder.stringToBytes('any data');
          const credentialApplication = await TestDataGenerator.generateRecordsWrite({
            author     : alice,
            recipient  : alice.did,
            module,
            modulePath : 'credentialApplication/credentialResponse', // incorrect path. correct path is `credentialResponse` because this record has no parent
            schema     : moduleDefinition.types.credentialResponse.schema,
            data
          });

          const reply = await dwn.processMessage(alice.did, credentialApplication.message, { dataStream: credentialApplication.dataStream });
          expect(reply.status.code).toBe(400);
          expect(reply.status.detail).toContain(DwnErrorCode.ModuleAuthorizationParentlessIncorrectModulePath);
          expect(reply.status.detail).toContain('requires a physical parent');
        });

        it('#690 - should only allow data format of a module-space record to be updated to any value allowed by the module configuration', async () => {
          const alice = await TestDataGenerator.generateDidKeyPersona();

          const moduleDefinition = socialMediaModuleDefinition;
          const module = moduleDefinition.module;

          const moduleConfig = await TestDataGenerator.generateModulesConfigure({
            author           : alice,
            moduleDefinition : moduleDefinition,
          });

          const moduleConfigureReply = await dwn.processMessage(alice.did, moduleConfig.message);
          expect(moduleConfigureReply.status.code).toBe(202);

          // write image record
          const data = TestDataGenerator.randomBytes(100);
          const imageRecordsWrite = await TestDataGenerator.generateRecordsWrite({
            author     : alice,
            recipient  : alice.did,
            module,
            modulePath : 'image',
            schema     : moduleDefinition.types.image.schema,
            dataFormat : moduleDefinition.types.image.dataFormats[0],
            data
          });
          const writeReply = await dwn.processMessage(alice.did, imageRecordsWrite.message, { dataStream: imageRecordsWrite.dataStream });
          expect(writeReply.status.code).toBe(202);

          // update the image to a not-allowed data format
          const newDataBytes = TestDataGenerator.randomBytes(100);
          const notAllowedUpdateWrite = await RecordsWrite.createFrom({
            recordsWriteMessage : imageRecordsWrite.message,
            dataFormat          : `not-allowed-data-format`,
            signer              : Jws.createSigner(alice),
            data                : newDataBytes
          });

          const newDataStream = DataStream.fromBytes(newDataBytes);
          const notAllowedUpdateWriteReply = await dwn.processMessage(alice.did, notAllowedUpdateWrite.message, { dataStream: newDataStream });
          expect(notAllowedUpdateWriteReply.status.code).toBe(400);
          expect(notAllowedUpdateWriteReply.status.detail).toContain(DwnErrorCode.ModuleAuthorizationIncorrectDataFormat);

          // update the image to a different allowed dataFormat
          const updateWrite = await RecordsWrite.createFrom({
            recordsWriteMessage : imageRecordsWrite.message,
            dataFormat          : moduleDefinition.types.image.dataFormats[1],
            signer              : Jws.createSigner(alice),
            data                : newDataBytes
          });

          const updateReply = await dwn.processMessage(alice.did, updateWrite.message, { dataStream: newDataStream });
          expect(updateReply.status.code).toBe(202);

          // verify the data format of the record is updated
          const recordsRead = await RecordsRead.create({
            filter : { recordId: imageRecordsWrite.message.recordId },
            signer : Jws.createSigner(alice),
          });
          const recordsReadReply = await dwn.processMessage(alice.did, recordsRead.message);
          expect(recordsReadReply.status.code).toBe(200);
          expect(recordsReadReply.entry!.recordsWrite?.descriptor.dataFormat).toBe(moduleDefinition.types.image.dataFormats[1]);
        });

        it('#690 - should allow any data format for a record if module definition does not explicitly specify the list of allowed data formats', async () => {
          const alice = await TestDataGenerator.generateDidKeyPersona();

          const moduleDefinition = minimalModuleDefinition;
          const module = moduleDefinition.module;

          const moduleConfig = await TestDataGenerator.generateModulesConfigure({
            author           : alice,
            moduleDefinition : moduleDefinition,
          });

          const moduleConfigureReply = await dwn.processMessage(alice.did, moduleConfig.message);
          expect(moduleConfigureReply.status.code).toBe(202);

          // write image record
          const data = TestDataGenerator.randomBytes(100);
          const imageRecordsWrite = await TestDataGenerator.generateRecordsWrite({
            author     : alice,
            recipient  : alice.did,
            module,
            modulePath : 'foo',
            schema     : 'any-schema',
            dataFormat : 'any-data-format',
            data
          });
          const writeReply = await dwn.processMessage(alice.did, imageRecordsWrite.message, { dataStream: imageRecordsWrite.dataStream });
          expect(writeReply.status.code).toBe(202);

          // update the image to a different data format
          const newDataFormat = 'any-new-data-format';
          const newDataBytes = TestDataGenerator.randomBytes(100);
          const updateWrite = await RecordsWrite.createFrom({
            recordsWriteMessage : imageRecordsWrite.message,
            dataFormat          : newDataFormat,
            signer              : Jws.createSigner(alice),
            data                : newDataBytes
          });

          const newDataStream = DataStream.fromBytes(newDataBytes);
          const updateReply = await dwn.processMessage(alice.did, updateWrite.message, { dataStream: newDataStream });
          expect(updateReply.status.code).toBe(202);

          // verify the data format of the record is updated
          const recordsRead = await RecordsRead.create({
            filter : { recordId: imageRecordsWrite.message.recordId },
            signer : Jws.createSigner(alice),
          });
          const recordsReadReply = await dwn.processMessage(alice.did, recordsRead.message);
          expect(recordsReadReply.status.code).toBe(200);
          expect(recordsReadReply.entry!.recordsWrite?.descriptor.dataFormat).toBe(newDataFormat);
        });

        it('should reject a plaintext RecordsWrite when the module type has encryptionRequired: true', async () => {
          const alice = await TestDataGenerator.generateDidKeyPersona();

          const moduleDefinition: ModuleDefinition = {
            module    : 'http://encryption-required-test.xyz',
            published : false,
            types     : {
              secret: {
                schema             : 'http://secret-schema',
                encryptionRequired : true,
              }
            },
            structure: {
              secret: {}
            }
          };

          const encryptedModuleDefinition = await Modules.deriveAndInjectPublicEncryptionKeys(
            moduleDefinition, TestDataGenerator.createModulePathKeyDeriver(alice.keyId, alice.encryptionKeyPair.privateJwk)
          );

          // Alice installs the module
          const moduleConfig = await TestDataGenerator.generateModulesConfigure({
            author           : alice,
            moduleDefinition : encryptedModuleDefinition,
          });
          const configReply = await dwn.processMessage(alice.did, moduleConfig.message);
          expect(configReply.status.code).toBe(202);

          // Alice writes a record WITHOUT encryption — should be rejected
          const data = Encoder.stringToBytes('plaintext secret');
          const recordsWrite = await TestDataGenerator.generateRecordsWrite({
            author     : alice,
            module     : moduleDefinition.module,
            modulePath : 'secret',
            schema     : 'http://secret-schema',
            data,
          });

          const writeReply = await dwn.processMessage(alice.did, recordsWrite.message, { dataStream: recordsWrite.dataStream });
          expect(writeReply.status.code).toBe(400);
          expect(writeReply.status.detail).toContain(DwnErrorCode.ModuleAuthorizationEncryptionRequired);
        });

        it('should accept an encrypted RecordsWrite when the module type has encryptionRequired: true', async () => {
          const alice = await TestDataGenerator.generateDidKeyPersona();

          const moduleDefinition: ModuleDefinition = {
            module    : 'http://encryption-required-test.xyz',
            published : false,
            types     : {
              secret: {
                schema             : 'http://secret-schema',
                encryptionRequired : true,
              }
            },
            structure: {
              secret: {}
            }
          };

          const encryptedModuleDefinition = await Modules.deriveAndInjectPublicEncryptionKeys(
            moduleDefinition, TestDataGenerator.createModulePathKeyDeriver(alice.keyId, alice.encryptionKeyPair.privateJwk)
          );

          // Alice installs the module
          const moduleConfig = await TestDataGenerator.generateModulesConfigure({
            author           : alice,
            moduleDefinition : encryptedModuleDefinition,
          });
          const configReply = await dwn.processMessage(alice.did, moduleConfig.message);
          expect(configReply.status.code).toBe(202);

          const data = Encoder.stringToBytes('encrypted secret');
          const dataEncryptionKey = TestDataGenerator.randomBytes(32);
          const dataEncryptionInitializationVector = TestDataGenerator.randomBytes(16);
          const encryptedData = await Encryption.encrypt(
            ContentEncryptionAlgorithm.A256CTR, dataEncryptionKey, dataEncryptionInitializationVector, data
          );
          const encryptionPublicKey = encryptedModuleDefinition.structure.secret.$keyAgreement!.publicKeyJwk;

          const encryptionInput: EncryptionInput = {
            initializationVector : dataEncryptionInitializationVector,
            key                  : dataEncryptionKey,
            keyEncryptionInputs  : [{
              algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
              keyId            : await Encryption.getKeyId(encryptionPublicKey),
              publicKey        : encryptionPublicKey,
              derivationScheme : KeyDerivationScheme.ModulePath
            }]
          };

          const recordsWrite = await TestDataGenerator.generateRecordsWrite({
            author     : alice,
            module     : moduleDefinition.module,
            modulePath : 'secret',
            schema     : 'http://secret-schema',
            data       : encryptedData,
            encryptionInput,
          });

          const writeReply = await dwn.processMessage(alice.did, recordsWrite.message, { dataStream: recordsWrite.dataStream });
          expect(writeReply.status.code).toBe(202);
        });

        it('should reject an encrypted role-readable RecordsWrite without a roleAudience keyEncryption entry', async () => {
          const alice = await TestDataGenerator.generateDidKeyPersona();

          const moduleDefinition: ModuleDefinition = {
            module    : 'http://role-audience-entry-required.xyz',
            published : false,
            types     : {
              thread      : { schema: 'http://thread-schema', dataFormats: ['application/json'] },
              participant : { schema: 'http://participant-schema', dataFormats: ['application/json'] },
              chat        : { schema: 'http://chat-schema', dataFormats: ['text/plain'], encryptionRequired: true },
            },
            structure: {
              thread: {
                participant : { $role: true },
                chat        : {
                  $actions: [
                    { role: 'thread/participant', can: ['read'] },
                  ],
                },
              },
            },
          };

          const encryptedModuleDefinition = await Modules.deriveAndInjectPublicEncryptionKeys(
            moduleDefinition, TestDataGenerator.createModulePathKeyDeriver(alice.keyId, alice.encryptionKeyPair.privateJwk)
          );

          const moduleConfig = await TestDataGenerator.generateModulesConfigure({
            author           : alice,
            moduleDefinition : encryptedModuleDefinition,
          });
          expect((await dwn.processMessage(alice.did, moduleConfig.message)).status.code).toBe(202);

          const thread = await TestDataGenerator.generateRecordsWrite({
            author     : alice,
            module     : moduleDefinition.module,
            modulePath : 'thread',
            schema     : 'http://thread-schema',
            dataFormat : 'application/json',
            data       : Encoder.stringToBytes('{"title":"secret"}'),
          });
          expect((await dwn.processMessage(alice.did, thread.message, { dataStream: thread.dataStream })).status.code).toBe(202);

          const data = Encoder.stringToBytes('encrypted chat');
          const dataEncryptionKey = TestDataGenerator.randomBytes(32);
          const dataEncryptionInitializationVector = TestDataGenerator.randomBytes(16);
          const encryptedData = await Encryption.encrypt(
            ContentEncryptionAlgorithm.A256CTR, dataEncryptionKey, dataEncryptionInitializationVector, data
          );
          const threadRuleSet = encryptedModuleDefinition.structure.thread;
          const chatRuleSet = threadRuleSet.chat as ModuleRuleSet;
          const modulePathPublicKey = chatRuleSet.$keyAgreement!.publicKeyJwk;
          const encryptionInput: EncryptionInput = {
            initializationVector : dataEncryptionInitializationVector,
            key                  : dataEncryptionKey,
            keyEncryptionInputs  : [{
              algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
              keyId            : await Encryption.getKeyId(modulePathPublicKey),
              publicKey        : modulePathPublicKey,
              derivationScheme : KeyDerivationScheme.ModulePath,
            }],
          };

          const recordsWrite = await TestDataGenerator.generateRecordsWrite({
            author          : alice,
            module          : moduleDefinition.module,
            modulePath      : 'thread/chat',
            parentContextId : thread.message.contextId,
            schema          : 'http://chat-schema',
            dataFormat      : 'text/plain',
            data            : encryptedData,
            encryptionInput,
          });

          const writeReply = await dwn.processMessage(alice.did, recordsWrite.message, { dataStream: recordsWrite.dataStream });
          expect(writeReply.status.code).toBe(400);
          expect(writeReply.status.detail).toContain(DwnErrorCode.ModuleAuthorizationEncryptionRoleAudienceEntryMissing);
        });

        it('should reject an encrypted role-readable RecordsWrite whose roleAudience entry references a missing audience record', async () => {
          const alice = await TestDataGenerator.generateDidKeyPersona();

          const moduleDefinition: ModuleDefinition = {
            module    : 'http://role-audience-record-required.xyz',
            published : false,
            types     : {
              thread      : { schema: 'http://thread-schema', dataFormats: ['application/json'] },
              participant : { schema: 'http://participant-schema', dataFormats: ['application/json'] },
              chat        : { schema: 'http://chat-schema', dataFormats: ['text/plain'], encryptionRequired: true },
            },
            structure: {
              thread: {
                participant : { $role: true },
                chat        : {
                  $actions: [
                    { role: 'thread/participant', can: ['read'] },
                  ],
                },
              },
            },
          };

          const encryptedModuleDefinition = await Modules.deriveAndInjectPublicEncryptionKeys(
            moduleDefinition, TestDataGenerator.createModulePathKeyDeriver(alice.keyId, alice.encryptionKeyPair.privateJwk)
          );

          const moduleConfig = await TestDataGenerator.generateModulesConfigure({
            author           : alice,
            moduleDefinition : encryptedModuleDefinition,
          });
          expect((await dwn.processMessage(alice.did, moduleConfig.message)).status.code).toBe(202);

          const thread = await TestDataGenerator.generateRecordsWrite({
            author     : alice,
            module     : moduleDefinition.module,
            modulePath : 'thread',
            schema     : 'http://thread-schema',
            dataFormat : 'application/json',
            data       : Encoder.stringToBytes('{"title":"secret"}'),
          });
          expect((await dwn.processMessage(alice.did, thread.message, { dataStream: thread.dataStream })).status.code).toBe(202);

          const dataEncryptionKey = TestDataGenerator.randomBytes(32);
          const dataEncryptionInitializationVector = TestDataGenerator.randomBytes(16);
          const encryptedData = await Encryption.encrypt(
            ContentEncryptionAlgorithm.A256CTR,
            dataEncryptionKey,
            dataEncryptionInitializationVector,
            Encoder.stringToBytes('encrypted chat'),
          );
          const threadRuleSet = encryptedModuleDefinition.structure.thread;
          const chatRuleSet = threadRuleSet.chat as ModuleRuleSet;
          const modulePathPublicKey = chatRuleSet.$keyAgreement!.publicKeyJwk;
          const audiencePublicKey = alice.encryptionKeyPair.publicJwk;
          const encryptionInput: EncryptionInput = {
            initializationVector : dataEncryptionInitializationVector,
            key                  : dataEncryptionKey,
            keyEncryptionInputs  : [
              {
                algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
                keyId            : await Encryption.getKeyId(modulePathPublicKey),
                publicKey        : modulePathPublicKey,
                derivationScheme : KeyDerivationScheme.ModulePath,
              },
              {
                algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
                keyId            : await Encryption.getKeyId(audiencePublicKey),
                publicKey        : audiencePublicKey,
                derivationScheme : ROLE_AUDIENCE_DERIVATION_SCHEME,
                module           : moduleDefinition.module,
                rolePath         : 'thread/participant',
              },
            ],
          };

          const recordsWrite = await TestDataGenerator.generateRecordsWrite({
            author          : alice,
            module          : moduleDefinition.module,
            modulePath      : 'thread/chat',
            parentContextId : thread.message.contextId,
            schema          : 'http://chat-schema',
            dataFormat      : 'text/plain',
            data            : encryptedData,
            encryptionInput,
          });

          const writeReply = await dwn.processMessage(alice.did, recordsWrite.message, { dataStream: recordsWrite.dataStream });
          expect(writeReply.status.code).toBe(400);
          expect(writeReply.status.detail).toContain(DwnErrorCode.ModuleAuthorizationEncryptionRoleAudienceMissing);
        });

        it('should accept an encrypted role-readable RecordsWrite when any source roleAudience entry matches an accepted audience record', async () => {
          const alice = await TestDataGenerator.generateDidKeyPersona();
          const bob = await TestDataGenerator.generateDidKeyPersona();

          const moduleDefinition: ModuleDefinition = {
            module    : 'http://role-audience-second-entry-accepted.xyz',
            published : false,
            types     : {
              thread      : { schema: 'http://thread-schema', dataFormats: ['application/json'] },
              participant : { schema: 'http://participant-schema', dataFormats: ['application/json'] },
              chat        : { schema: 'http://chat-schema', dataFormats: ['text/plain'], encryptionRequired: true },
            },
            structure: {
              thread: {
                participant : { $role: true },
                chat        : {
                  $actions: [
                    { role: 'thread/participant', can: ['read'] },
                  ],
                },
              },
            },
          };

          const encryptedModuleDefinition = await Modules.deriveAndInjectPublicEncryptionKeys(
            moduleDefinition, TestDataGenerator.createModulePathKeyDeriver(alice.keyId, alice.encryptionKeyPair.privateJwk)
          );

          const moduleConfig = await TestDataGenerator.generateModulesConfigure({
            author           : alice,
            moduleDefinition : encryptedModuleDefinition,
          });
          expect((await dwn.processMessage(alice.did, moduleConfig.message)).status.code).toBe(202);

          const thread = await TestDataGenerator.generateRecordsWrite({
            author     : alice,
            module     : moduleDefinition.module,
            modulePath : 'thread',
            schema     : 'http://thread-schema',
            dataFormat : 'application/json',
            data       : Encoder.stringToBytes('{"title":"secret"}'),
          });
          expect((await dwn.processMessage(alice.did, thread.message, { dataStream: thread.dataStream })).status.code).toBe(202);

          const rolePath = 'thread/participant';
          const threadRuleSet = encryptedModuleDefinition.structure.thread;
          const participantRuleSet = threadRuleSet.participant as ModuleRuleSet;
          const audience = await createAudienceControlWrite({
            author      : alice,
            contextId   : thread.message.contextId,
            module      : moduleDefinition.module,
            rolePath,
            roleRuleSet : participantRuleSet,
          });
          expect((await dwn.processMessage(
            alice.did,
            audience.recordsWrite.message,
            { dataStream: DataStream.fromBytes(audience.dataBytes) }
          )).status.code).toBe(202);

          const dataEncryptionKey = TestDataGenerator.randomBytes(32);
          const dataEncryptionInitializationVector = TestDataGenerator.randomBytes(16);
          const encryptedData = await Encryption.encrypt(
            ContentEncryptionAlgorithm.A256CTR,
            dataEncryptionKey,
            dataEncryptionInitializationVector,
            Encoder.stringToBytes('encrypted chat'),
          );
          const chatRuleSet = threadRuleSet.chat as ModuleRuleSet;
          const modulePathPublicKey = chatRuleSet.$keyAgreement!.publicKeyJwk;
          const encryptionInput: EncryptionInput = {
            initializationVector : dataEncryptionInitializationVector,
            key                  : dataEncryptionKey,
            keyEncryptionInputs  : [
              {
                algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
                keyId            : await Encryption.getKeyId(modulePathPublicKey),
                publicKey        : modulePathPublicKey,
                derivationScheme : KeyDerivationScheme.ModulePath,
              },
              {
                algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
                keyId            : await Encryption.getKeyId(bob.encryptionKeyPair.publicJwk),
                publicKey        : bob.encryptionKeyPair.publicJwk,
                derivationScheme : ROLE_AUDIENCE_DERIVATION_SCHEME,
                module           : moduleDefinition.module,
                rolePath,
              },
              {
                algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
                keyId            : audience.keyId,
                publicKey        : alice.encryptionKeyPair.publicJwk,
                derivationScheme : ROLE_AUDIENCE_DERIVATION_SCHEME,
                module           : moduleDefinition.module,
                rolePath,
              },
            ],
          };

          const recordsWrite = await TestDataGenerator.generateRecordsWrite({
            author          : alice,
            module          : moduleDefinition.module,
            modulePath      : 'thread/chat',
            parentContextId : thread.message.contextId,
            schema          : 'http://chat-schema',
            dataFormat      : 'text/plain',
            data            : encryptedData,
            encryptionInput,
          });

          const writeReply = await dwn.processMessage(alice.did, recordsWrite.message, { dataStream: recordsWrite.dataStream });
          expect(writeReply.status.code).toBe(202);
        });

        it('should admit role-audience records and deliveries that reference a stored non-current audience key', async () => {
          const alice = await TestDataGenerator.generateDidKeyPersona();
          const bob = await TestDataGenerator.generateDidKeyPersona();

          const moduleDefinition: ModuleDefinition = {
            module    : 'http://role-audience-loser-key-admission.xyz',
            published : false,
            types     : {
              member  : { schema: 'http://member-schema', dataFormats: ['application/json'] },
              message : { schema: 'http://message-schema', dataFormats: ['text/plain'], encryptionRequired: true },
            },
            structure: {
              member: {
                $role: true,
              },
              message: {
                $actions: [
                  { role: 'member', can: ['read'] },
                ],
              },
            },
          };

          const encryptedModuleDefinition = await installEncryptedModule(alice, moduleDefinition);
          const memberRuleSet = encryptedModuleDefinition.structure.member as ModuleRuleSet;
          const messageRuleSet = encryptedModuleDefinition.structure.message as ModuleRuleSet;
          const rolePath = 'member';
          const bobGrantId = await grantModulePathWriteAccess({
            dwn,
            grantee    : bob,
            module     : moduleDefinition.module,
            modulePath : rolePath,
            tenant     : alice,
          });
          const loserDateCreated = Time.createOffsetTimestamp({ seconds: 1 });
          const currentDateCreated = Time.createOffsetTimestamp({ seconds: 2 });

          const loserAudience = await createAudienceControlWrite({
            author            : bob,
            dateCreated       : loserDateCreated,
            permissionGrantId : bobGrantId,
            module            : moduleDefinition.module,
            rolePath,
            roleRuleSet       : memberRuleSet,
          });
          expect((await dwn.processMessage(
            alice.did,
            loserAudience.recordsWrite.message,
            { dataStream: DataStream.fromBytes(loserAudience.dataBytes) }
          )).status.code).toBe(202);

          const currentAudience = await createAudienceControlWrite({
            author      : alice,
            dateCreated : currentDateCreated,
            module      : moduleDefinition.module,
            rolePath,
            roleRuleSet : memberRuleSet,
          });
          expect((await dwn.processMessage(
            alice.did,
            currentAudience.recordsWrite.message,
            { dataStream: DataStream.fromBytes(currentAudience.dataBytes) }
          )).status.code).toBe(202);

          const bobMemberRole = await TestDataGenerator.generateRecordsWrite({
            author     : alice,
            data       : Encoder.stringToBytes('bob is a member'),
            dataFormat : 'application/json',
            module     : moduleDefinition.module,
            modulePath : rolePath,
            recipient  : bob.did,
            schema     : 'http://member-schema',
          });
          expect((await dwn.processMessage(
            alice.did,
            bobMemberRole.message,
            { dataStream: bobMemberRole.dataStream }
          )).status.code).toBe(202);

          const buildEncryptedMessage = async (plaintext: string): Promise<GenerateRecordsWriteOutput> => {
            const dataEncryptionKey = TestDataGenerator.randomBytes(32);
            const dataEncryptionInitializationVector = TestDataGenerator.randomBytes(16);
            const encryptedData = await Encryption.encrypt(
              ContentEncryptionAlgorithm.A256CTR,
              dataEncryptionKey,
              dataEncryptionInitializationVector,
              Encoder.stringToBytes(plaintext),
            );
            const modulePathPublicKey = messageRuleSet.$keyAgreement!.publicKeyJwk;
            const encryptionInput: EncryptionInput = {
              initializationVector : dataEncryptionInitializationVector,
              key                  : dataEncryptionKey,
              keyEncryptionInputs  : [
                {
                  algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
                  keyId            : await Encryption.getKeyId(modulePathPublicKey),
                  publicKey        : modulePathPublicKey,
                  derivationScheme : KeyDerivationScheme.ModulePath,
                },
                {
                  algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
                  keyId            : loserAudience.keyId,
                  publicKey        : bob.encryptionKeyPair.publicJwk,
                  derivationScheme : ROLE_AUDIENCE_DERIVATION_SCHEME,
                  module           : moduleDefinition.module,
                  rolePath,
                },
              ],
            };

            return TestDataGenerator.generateRecordsWrite({
              author     : alice,
              module     : moduleDefinition.module,
              modulePath : 'message',
              schema     : 'http://message-schema',
              dataFormat : 'text/plain',
              data       : encryptedData,
              encryptionInput,
            });
          };

          const directWrite = await buildEncryptedMessage('direct write to loser key');
          const directReply = await dwn.processMessage(alice.did, directWrite.message, { dataStream: directWrite.dataStream });
          expect(directReply.status.code).toBe(202);

          const replicatedWrite = await buildEncryptedMessage('replicated write to loser key');
          const replicatedResult = await dwn.applyReplicatedMessage(
            alice.did,
            replicatedWrite.message,
            { dataStream: replicatedWrite.dataStream },
          );
          expect(replicatedResult).toEqual(expect.objectContaining({ kind: 'Applied' }));

          const delivery = await createDeliveryControlWrite({
            author             : alice,
            keyId              : loserAudience.keyId,
            module             : moduleDefinition.module,
            recipient          : bob.did,
            recipientAuthority : EncryptionControlDeliveryRecipientAuthority.RoleHolder,
            rolePath,
            roleRuleSet        : memberRuleSet,
          });
          const deliveryReply = await dwn.processMessage(
            alice.did,
            delivery.recordsWrite.message,
            { dataStream: DataStream.fromBytes(delivery.dataBytes) },
          );
          expect(deliveryReply.status.code).toBe(202);
        });

        it('should reject an encrypted role-readable RecordsWrite when the roleAudience keyId does not match the audience record', async () => {
          const alice = await TestDataGenerator.generateDidKeyPersona();
          const bob = await TestDataGenerator.generateDidKeyPersona();

          const moduleDefinition: ModuleDefinition = {
            module    : 'http://role-audience-key-id-bound.xyz',
            published : false,
            types     : {
              thread      : { schema: 'http://thread-schema', dataFormats: ['application/json'] },
              participant : { schema: 'http://participant-schema', dataFormats: ['application/json'] },
              chat        : { schema: 'http://chat-schema', dataFormats: ['text/plain'], encryptionRequired: true },
            },
            structure: {
              thread: {
                participant : { $role: true },
                chat        : {
                  $actions: [
                    { role: 'thread/participant', can: ['read'] },
                  ],
                },
              },
            },
          };

          const encryptedModuleDefinition = await Modules.deriveAndInjectPublicEncryptionKeys(
            moduleDefinition, TestDataGenerator.createModulePathKeyDeriver(alice.keyId, alice.encryptionKeyPair.privateJwk)
          );

          const moduleConfig = await TestDataGenerator.generateModulesConfigure({
            author           : alice,
            moduleDefinition : encryptedModuleDefinition,
          });
          expect((await dwn.processMessage(alice.did, moduleConfig.message)).status.code).toBe(202);

          const thread = await TestDataGenerator.generateRecordsWrite({
            author     : alice,
            module     : moduleDefinition.module,
            modulePath : 'thread',
            schema     : 'http://thread-schema',
            dataFormat : 'application/json',
            data       : Encoder.stringToBytes('{"title":"secret"}'),
          });
          expect((await dwn.processMessage(alice.did, thread.message, { dataStream: thread.dataStream })).status.code).toBe(202);

          const rolePath = 'thread/participant';
          const threadRuleSet = encryptedModuleDefinition.structure.thread;
          const participantRuleSet = threadRuleSet.participant as ModuleRuleSet;
          const audience = await createAudienceControlWrite({
            author      : alice,
            contextId   : thread.message.contextId,
            module      : moduleDefinition.module,
            rolePath,
            roleRuleSet : participantRuleSet,
          });
          expect((await dwn.processMessage(
            alice.did,
            audience.recordsWrite.message,
            { dataStream: DataStream.fromBytes(audience.dataBytes) }
          )).status.code).toBe(202);

          const dataEncryptionKey = TestDataGenerator.randomBytes(32);
          const dataEncryptionInitializationVector = TestDataGenerator.randomBytes(16);
          const encryptedData = await Encryption.encrypt(
            ContentEncryptionAlgorithm.A256CTR,
            dataEncryptionKey,
            dataEncryptionInitializationVector,
            Encoder.stringToBytes('encrypted chat'),
          );
          const chatRuleSet = threadRuleSet.chat as ModuleRuleSet;
          const modulePathPublicKey = chatRuleSet.$keyAgreement!.publicKeyJwk;
          const encryptionInput: EncryptionInput = {
            initializationVector : dataEncryptionInitializationVector,
            key                  : dataEncryptionKey,
            keyEncryptionInputs  : [
              {
                algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
                keyId            : await Encryption.getKeyId(modulePathPublicKey),
                publicKey        : modulePathPublicKey,
                derivationScheme : KeyDerivationScheme.ModulePath,
              },
              {
                algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
                keyId            : await Encryption.getKeyId(bob.encryptionKeyPair.publicJwk),
                publicKey        : bob.encryptionKeyPair.publicJwk,
                derivationScheme : ROLE_AUDIENCE_DERIVATION_SCHEME,
                module           : moduleDefinition.module,
                rolePath,
              },
            ],
          };

          const recordsWrite = await TestDataGenerator.generateRecordsWrite({
            author          : alice,
            module          : moduleDefinition.module,
            modulePath      : 'thread/chat',
            parentContextId : thread.message.contextId,
            schema          : 'http://chat-schema',
            dataFormat      : 'text/plain',
            data            : encryptedData,
            encryptionInput,
          });

          const writeReply = await dwn.processMessage(alice.did, recordsWrite.message, { dataStream: recordsWrite.dataStream });
          expect(writeReply.status.code).toBe(400);
          expect(writeReply.status.detail).toContain(DwnErrorCode.ModuleAuthorizationEncryptionRoleAudienceMissing);
        });


        it('should accept an encrypted role-readable RecordsWrite with a matching audience record', async () => {
          const alice = await TestDataGenerator.generateDidKeyPersona();

          const moduleDefinition: ModuleDefinition = {
            module    : 'http://role-audience-entry-accepted.xyz',
            published : false,
            types     : {
              thread      : { schema: 'http://thread-schema', dataFormats: ['application/json'] },
              participant : { schema: 'http://participant-schema', dataFormats: ['application/json'] },
              chat        : { schema: 'http://chat-schema', dataFormats: ['text/plain'], encryptionRequired: true },
            },
            structure: {
              thread: {
                participant : { $role: true },
                chat        : {
                  $actions: [
                    { role: 'thread/participant', can: ['read'] },
                  ],
                },
              },
            },
          };

          const encryptedModuleDefinition = await Modules.deriveAndInjectPublicEncryptionKeys(
            moduleDefinition, TestDataGenerator.createModulePathKeyDeriver(alice.keyId, alice.encryptionKeyPair.privateJwk)
          );

          const moduleConfig = await TestDataGenerator.generateModulesConfigure({
            author           : alice,
            moduleDefinition : encryptedModuleDefinition,
          });
          expect((await dwn.processMessage(alice.did, moduleConfig.message)).status.code).toBe(202);

          const thread = await TestDataGenerator.generateRecordsWrite({
            author     : alice,
            module     : moduleDefinition.module,
            modulePath : 'thread',
            schema     : 'http://thread-schema',
            dataFormat : 'application/json',
            data       : Encoder.stringToBytes('{"title":"secret"}'),
          });
          expect((await dwn.processMessage(alice.did, thread.message, { dataStream: thread.dataStream })).status.code).toBe(202);

          const rolePath = 'thread/participant';
          const threadRuleSet = encryptedModuleDefinition.structure.thread;
          const participantRuleSet = threadRuleSet.participant as ModuleRuleSet;
          const audience = await createAudienceControlWrite({
            author      : alice,
            contextId   : thread.message.contextId,
            module      : moduleDefinition.module,
            rolePath,
            roleRuleSet : participantRuleSet,
          });
          expect((await dwn.processMessage(
            alice.did,
            audience.recordsWrite.message,
            { dataStream: DataStream.fromBytes(audience.dataBytes) }
          )).status.code).toBe(202);

          const data = Encoder.stringToBytes('encrypted chat');
          const dataEncryptionKey = TestDataGenerator.randomBytes(32);
          const dataEncryptionInitializationVector = TestDataGenerator.randomBytes(16);
          const encryptedData = await Encryption.encrypt(
            ContentEncryptionAlgorithm.A256CTR, dataEncryptionKey, dataEncryptionInitializationVector, data
          );
          const chatRuleSet = threadRuleSet.chat as ModuleRuleSet;
          const modulePathPublicKey = chatRuleSet.$keyAgreement!.publicKeyJwk;
          const encryptionInput: EncryptionInput = {
            initializationVector : dataEncryptionInitializationVector,
            key                  : dataEncryptionKey,
            keyEncryptionInputs  : [
              {
                algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
                keyId            : await Encryption.getKeyId(modulePathPublicKey),
                publicKey        : modulePathPublicKey,
                derivationScheme : KeyDerivationScheme.ModulePath,
              },
              {
                algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
                keyId            : audience.keyId,
                publicKey        : alice.encryptionKeyPair.publicJwk,
                derivationScheme : ROLE_AUDIENCE_DERIVATION_SCHEME,
                module           : moduleDefinition.module,
                rolePath,
              },
            ],
          };

          const recordsWrite = await TestDataGenerator.generateRecordsWrite({
            author          : alice,
            module          : moduleDefinition.module,
            modulePath      : 'thread/chat',
            parentContextId : thread.message.contextId,
            schema          : 'http://chat-schema',
            dataFormat      : 'text/plain',
            data            : encryptedData,
            encryptionInput,
          });

          const writeReply = await dwn.processMessage(alice.did, recordsWrite.message, { dataStream: recordsWrite.dataStream });
          expect(writeReply.status.code).toBe(202);
        });

        it('should require plaintext for module types without encryptionRequired', async () => {
          const alice = await TestDataGenerator.generateDidKeyPersona();

          const moduleDefinition: ModuleDefinition = {
            module    : 'http://mixed-encryption-test.xyz',
            published : false,
            types     : {
              public : {},
              secret : { encryptionRequired: true },
            },
            structure: {
              public : {},
              secret : {},
            }
          };

          const encryptedModuleDefinition = await Modules.deriveAndInjectPublicEncryptionKeys(
            moduleDefinition, TestDataGenerator.createModulePathKeyDeriver(alice.keyId, alice.encryptionKeyPair.privateJwk)
          );

          // Alice installs the module
          const moduleConfig = await TestDataGenerator.generateModulesConfigure({
            author           : alice,
            moduleDefinition : encryptedModuleDefinition,
          });
          const configReply = await dwn.processMessage(alice.did, moduleConfig.message);
          expect(configReply.status.code).toBe(202);

          // Plaintext write to the non-encrypted type — should succeed
          const data = Encoder.stringToBytes('public data');
          const recordsWrite = await TestDataGenerator.generateRecordsWrite({
            author     : alice,
            module     : moduleDefinition.module,
            modulePath : 'public',
            data,
          });

          const writeReply = await dwn.processMessage(alice.did, recordsWrite.message, { dataStream: recordsWrite.dataStream });
          expect(writeReply.status.code).toBe(202);

          const dataEncryptionKey = TestDataGenerator.randomBytes(32);
          const initializationVector = TestDataGenerator.randomBytes(16);
          const encryptedData = await Encryption.encrypt(
            ContentEncryptionAlgorithm.A256CTR,
            dataEncryptionKey,
            initializationVector,
            data,
          );
          const publicPathKey = encryptedModuleDefinition.structure.public.$keyAgreement!.publicKeyJwk;
          const encryptedWrite = await TestDataGenerator.generateRecordsWrite({
            author          : alice,
            data            : encryptedData,
            encryptionInput : {
              initializationVector,
              key                 : dataEncryptionKey,
              keyEncryptionInputs : [{
                algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
                derivationScheme : KeyDerivationScheme.ModulePath,
                keyId            : await Encryption.getKeyId(publicPathKey),
                publicKey        : publicPathKey,
              }],
            },
            module     : moduleDefinition.module,
            modulePath : 'public',
          });

          const encryptedReply = await dwn.processMessage(
            alice.did,
            encryptedWrite.message,
            { dataStream: encryptedWrite.dataStream },
          );
          expect(encryptedReply.status.code).toBe(400);
          expect(encryptedReply.status.detail).toContain(DwnErrorCode.ModuleAuthorizationEncryptionNotAllowed);
        });

        it('should fail authorization if record schema is not allowed at the hierarchical level attempted for the RecordsWrite', async () => {
        // scenario: Attempt writing of records at 3 levels in the hierarchy to cover all possible cases of missing rule sets
          const alice = await TestDataGenerator.generateDidKeyPersona();

          const moduleDefinition = credentialIssuanceModuleDefinition;
          const module = moduleDefinition.module;
          const moduleConfig = await TestDataGenerator.generateModulesConfigure({
            author: alice,
            moduleDefinition
          });
          const credentialApplicationSchema = moduleDefinition.types.credentialApplication.schema;
          const credentialResponseSchema = moduleDefinition.types.credentialResponse.schema;

          const moduleConfigureReply = await dwn.processMessage(alice.did, moduleConfig.message);
          expect(moduleConfigureReply.status.code).toBe(202);

          // Try and fail to write a 'credentialResponse', which is not allowed at the top level of the record hierarchy
          const data = Encoder.stringToBytes('any data');
          const failedCredentialResponse = await TestDataGenerator.generateRecordsWrite({
            author     : alice,
            recipient  : alice.did,
            module,
            modulePath : 'credentialResponse',
            schema     : credentialResponseSchema, // this is a known schema type, but not allowed for a module root record
            data
          });
          const failedCredentialResponseReply =
            await dwn.processMessage(alice.did, failedCredentialResponse.message, { dataStream: failedCredentialResponse.dataStream });
          expect(failedCredentialResponseReply.status.code).toBe(400);
          expect(failedCredentialResponseReply.status.detail).toContain(DwnErrorCode.ModuleAuthorizationInvalidType);
          expect(failedCredentialResponseReply.status.errorCode).toBe(DwnErrorCode.ModuleAuthorizationInvalidType);

          // Successfully write a 'credentialApplication' at the top level of the of the record hierarchy
          const credentialApplication = await TestDataGenerator.generateRecordsWrite({
            author     : alice,
            recipient  : alice.did,
            module,
            modulePath : 'credentialApplication', // allowed at root level
            schema     : credentialApplicationSchema,
            data
          });
          const credentialApplicationReply = await dwn.processMessage(
            alice.did, credentialApplication.message, { dataStream: credentialApplication.dataStream });
          expect(credentialApplicationReply.status.code).toBe(202);

          // Try and fail to write another 'credentialApplication' below the first 'credentialApplication'
          const failedCredentialApplication = await TestDataGenerator.generateRecordsWrite({
            author          : alice,
            recipient       : alice.did,
            module,
            modulePath      : 'credentialApplication/credentialApplication', // credentialApplications may not be nested below another credentialApplication
            schema          : credentialApplicationSchema,
            parentContextId : credentialApplication.message.contextId,
            data
          });
          const failedCredentialApplicationReply2 =
            await dwn.processMessage(alice.did, failedCredentialApplication.message, { dataStream: failedCredentialApplication.dataStream });
          expect(failedCredentialApplicationReply2.status.code).toBe(400);
          expect(failedCredentialApplicationReply2.status.detail).toContain(DwnErrorCode.ModuleAuthorizationInvalidType);

          // Successfully write a 'credentialResponse' below the 'credentialApplication'
          const credentialResponse = await TestDataGenerator.generateRecordsWrite({
            author          : alice,
            recipient       : alice.did,
            module,
            modulePath      : 'credentialApplication/credentialResponse',
            schema          : credentialResponseSchema,
            parentContextId : credentialApplication.message.contextId,
            data
          });
          const credentialResponseReply =
            await dwn.processMessage(alice.did, credentialResponse.message, { dataStream: credentialResponse.dataStream });
          expect(credentialResponseReply.status.code).toBe(202);

          // Try and fail to write a 'credentialApplication' below 'credentialApplication/credentialResponse'
          // Testing case where there is no rule set for any record type at the given level in the hierarchy
          const nestedCredentialApplication = await TestDataGenerator.generateRecordsWrite({
            author          : alice,
            recipient       : alice.did,
            module,
            modulePath      : 'credentialApplication/credentialResponse/credentialApplication',
            schema          : credentialApplicationSchema,
            parentContextId : credentialResponse.message.contextId,
            data
          });
          const nestedCredentialApplicationReply =
            await dwn.processMessage(alice.did, nestedCredentialApplication.message, { dataStream: nestedCredentialApplication.dataStream });
          expect(nestedCredentialApplicationReply.status.code).toBe(400);
          expect(nestedCredentialApplicationReply.status.detail).toContain(DwnErrorCode.ModuleAuthorizationInvalidType);
        });

        it('should only allow DWN owner to write if record does not have an action rule defined', async () => {
          const alice = await TestDataGenerator.generateDidKeyPersona();

          // write a module definition without an explicit action rule
          const moduleDefinition = privateModule;
          const module = moduleDefinition.module;
          const moduleConfig = await TestDataGenerator.generateModulesConfigure({
            author: alice,
            moduleDefinition
          });

          const moduleConfigureReply = await dwn.processMessage(alice.did, moduleConfig.message);
          expect(moduleConfigureReply.status.code).toBe(202);

          // test that Alice is allowed to write to her own DWN
          const data = Encoder.stringToBytes('any data');
          const aliceWriteMessageData = await TestDataGenerator.generateRecordsWrite({
            author     : alice,
            recipient  : alice.did,
            module,
            modulePath : 'privateNote', // this comes from `types`
            schema     : moduleDefinition.types.privateNote.schema,
            dataFormat : moduleDefinition.types.privateNote.dataFormats[0],
            data
          });

          let reply = await dwn.processMessage(alice.did, aliceWriteMessageData.message, { dataStream: aliceWriteMessageData.dataStream });
          expect(reply.status.code).toBe(202);

          // test that Bob is not allowed to write to Alice's DWN
          const bob = await TestDataGenerator.generateDidKeyPersona();
          const bobWriteMessageData = await TestDataGenerator.generateRecordsWrite({
            author     : bob,
            recipient  : alice.did,
            module,
            modulePath : 'privateNote', // this comes from `types`
            schema     : 'private-note',
            dataFormat : moduleDefinition.types.privateNote.dataFormats[0],
            data
          });

          reply = await dwn.processMessage(alice.did, bobWriteMessageData.message, { dataStream: bobWriteMessageData.dataStream });
          expect(reply.status.code).toBe(401);
          expect(reply.status.detail).toContain(DwnErrorCode.ModuleAuthorizationActionRulesNotFound);
        });

        it('should look up recipient path with ancestor depth of 2+ (excluding self) in action rule correctly', async () => {
          // simulate a DEX module with at least 3 layers of message exchange: ask -> offer -> fulfillment
          // make sure recipient of offer can send fulfillment

          const alice = await TestDataGenerator.generateDidKeyPersona();
          const pfi = await TestDataGenerator.generateDidKeyPersona();

          // write a DEX module definition
          const moduleDefinition = dexModuleDefinition;
          const module = moduleDefinition.module;

          // write the DEX module in the PFI
          const moduleConfig = await TestDataGenerator.generateModulesConfigure({
            author           : pfi,
            moduleDefinition : moduleDefinition
          });

          const moduleConfigureReply = await dwn.processMessage(pfi.did, moduleConfig.message);
          expect(moduleConfigureReply.status.code).toBe(202);

          // simulate Alice's ask and PFI's offer already occurred
          const data = Encoder.stringToBytes('irrelevant');
          const askMessageData = await TestDataGenerator.generateRecordsWrite({
            author     : alice,
            recipient  : pfi.did,
            schema     : moduleDefinition.types.ask.schema,
            module,
            modulePath : 'ask',
            data
          });

          let reply = await dwn.processMessage(pfi.did, askMessageData.message, { dataStream: askMessageData.dataStream });
          expect(reply.status.code).toBe(202);

          const offerMessageData = await TestDataGenerator.generateRecordsWrite({
            author          : pfi,
            recipient       : alice.did,
            schema          : moduleDefinition.types.offer.schema,
            parentContextId : askMessageData.message.contextId,
            module,
            modulePath      : 'ask/offer',
            data
          });

          reply = await dwn.processMessage(pfi.did, offerMessageData.message, { dataStream: offerMessageData.dataStream });
          expect(reply.status.code).toBe(202);

          // the actual test: making sure fulfillment message is accepted
          const fulfillmentMessageData = await TestDataGenerator.generateRecordsWrite({
            author          : alice,
            recipient       : pfi.did,
            schema          : moduleDefinition.types.fulfillment.schema,
            parentContextId : offerMessageData.message.contextId,
            module,
            modulePath      : 'ask/offer/fulfillment',
            data
          });
          reply = await dwn.processMessage(pfi.did, fulfillmentMessageData.message, { dataStream: fulfillmentMessageData.dataStream });
          expect(reply.status.code).toBe(202);

          // verify the fulfillment message is stored
          const recordsQueryMessageData = await TestDataGenerator.generateRecordsQuery({
            author : pfi,
            filter : { recordId: fulfillmentMessageData.message.recordId }
          });

          // verify the data is written
          const recordsQueryReply = await dwn.processMessage(
            pfi.did, recordsQueryMessageData.message);
          expect(recordsQueryReply.status.code).toBe(200);
          expect(recordsQueryReply.entries).toHaveLength(1);
          expect(recordsQueryReply.entries![0].descriptor.dataCid).toBe(fulfillmentMessageData.message.descriptor.dataCid);
        });

        it('should fail authorization if incoming message contains `parentId` that leads to no record', async () => {
          // 1. DEX module with at least 3 layers of message exchange: ask -> offer -> fulfillment
          // 2. Alice sends an ask to a PFI
          // 3. Alice sends a fulfillment to an non-existent offer to the PFI

          const alice = await TestDataGenerator.generateDidKeyPersona();
          const pfi = await TestDataGenerator.generateDidKeyPersona();

          // write a DEX module definition
          const moduleDefinition = dexModuleDefinition;
          const module = moduleDefinition.module;

          // write the DEX module in the PFI
          const moduleConfig = await TestDataGenerator.generateModulesConfigure({
            author           : pfi,
            moduleDefinition : moduleDefinition
          });

          const moduleConfigureReply = await dwn.processMessage(pfi.did, moduleConfig.message);
          expect(moduleConfigureReply.status.code).toBe(202);

          // simulate Alice's ask
          const data = Encoder.stringToBytes('irrelevant');
          const askMessageData = await TestDataGenerator.generateRecordsWrite({
            author     : alice,
            recipient  : pfi.did,
            schema     : moduleDefinition.types.ask.schema,
            module,
            modulePath : 'ask',
            data
          });

          let reply = await dwn.processMessage(pfi.did, askMessageData.message, { dataStream: askMessageData.dataStream });
          expect(reply.status.code).toBe(202);

          // the actual test: making sure fulfillment message fails
          const fulfillmentMessageData = await TestDataGenerator.generateRecordsWrite({
            author          : alice,
            recipient       : pfi.did,
            schema          : moduleDefinition.types.fulfillment.schema,
            parentContextId : 'nonExistentId', // NOTE: this will point to a non-existent parent
            modulePath      : 'ask/offer/fulfillment',
            module,
            data
          });

          reply = await dwn.processMessage(pfi.did, fulfillmentMessageData.message, { dataStream: fulfillmentMessageData.dataStream });
          expect(reply.status.code).toBe(400);
          expect(reply.status.detail).toContain(DwnErrorCode.ModuleAuthorizationParentRecordNotFound);
        });

        it('should 400 if expected CID of `encryption` mismatches the `encryptionCid` in `authorization`', async () => {
          const alice = await TestDataGenerator.generatePersona();
          TestStubGenerator.stubDidResolver(didResolver, [alice]);

          // configure module
          const moduleDefinition = emailModuleDefinition as ModuleDefinition;
          const module = moduleDefinition.module;
          const modulesConfig = await TestDataGenerator.generateModulesConfigure({
            author: alice,
            moduleDefinition
          });

          const modulesConfigureReply = await dwn.processMessage(alice.did, modulesConfig.message);
          expect(modulesConfigureReply.status.code).toBe(202);

          const bobMessageBytes = Encoder.stringToBytes('message from bob');
          const dataEncryptionInitializationVector = TestDataGenerator.randomBytes(16);
          const dataEncryptionKey = TestDataGenerator.randomBytes(32);
          const bobMessageEncryptedBytes = await Encryption.encrypt(
            ContentEncryptionAlgorithm.A256CTR, dataEncryptionKey, dataEncryptionInitializationVector, bobMessageBytes
          );

          const encryptionInput: EncryptionInput = {
            initializationVector : dataEncryptionInitializationVector,
            key                  : dataEncryptionKey,
            keyEncryptionInputs  : [{
              algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
              keyId            : await Encryption.getKeyId(alice.encryptionKeyPair.publicJwk),
              publicKey        : alice.encryptionKeyPair.publicJwk,
              derivationScheme : KeyDerivationScheme.ModulePath
            }]
          };
          const { message, dataStream } = await TestDataGenerator.generateRecordsWrite({
            author     : alice,
            module,
            modulePath : 'email',
            schema     : 'email',
            data       : bobMessageEncryptedBytes,
            encryptionInput
          });

          // Replace valid `encryption` property with a mismatching one while keeping the envelope schema-valid.
          message.encryption!.initializationVector = Encoder.bytesToBase64Url(TestDataGenerator.randomBytes(16));

          const recordsWriteHandler = new RecordsWriteHandler({
            didResolver, messageStore, dataStore, coreModules           : new CoreModuleRegistry(), eventLog,
            validationStateReader : createTestValidationStateReader({ messageStore, dataStore }),
          });
          const writeReply = await recordsWriteHandler.handle({ tenant: alice.did, message, dataStream: dataStream! });

          expect(writeReply.status.code).toBe(400);
          expect(writeReply.status.detail).toContain(DwnErrorCode.RecordsWriteValidateIntegrityEncryptionCidMismatch);
        });

        it('should 400 if `encryption` is present without a signed encryptionCid', async () => {
          const alice = await TestDataGenerator.generatePersona();
          TestStubGenerator.stubDidResolver(didResolver, [alice]);

          const moduleDefinition = emailModuleDefinition as ModuleDefinition;
          const module = moduleDefinition.module;
          const modulesConfig = await TestDataGenerator.generateModulesConfigure({
            author: alice,
            moduleDefinition
          });

          const modulesConfigureReply = await dwn.processMessage(alice.did, modulesConfig.message);
          expect(modulesConfigureReply.status.code).toBe(202);

          const messageBytes = Encoder.stringToBytes('encrypted message');
          const dataEncryptionInitializationVector = TestDataGenerator.randomBytes(16);
          const dataEncryptionKey = TestDataGenerator.randomBytes(32);
          const encryptedBytes = await Encryption.encrypt(
            ContentEncryptionAlgorithm.A256CTR, dataEncryptionKey, dataEncryptionInitializationVector, messageBytes
          );

          const encryptionInput: EncryptionInput = {
            initializationVector : dataEncryptionInitializationVector,
            key                  : dataEncryptionKey,
            keyEncryptionInputs  : [{
              algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
              derivationScheme : KeyDerivationScheme.ModulePath,
              keyId            : await Encryption.getKeyId(alice.encryptionKeyPair.publicJwk),
              publicKey        : alice.encryptionKeyPair.publicJwk,
            }],
          };
          const { message, dataStream } = await TestDataGenerator.generateRecordsWrite({
            author     : alice,
            data       : encryptedBytes,
            encryptionInput,
            module,
            modulePath : 'email',
            schema     : 'email',
          });

          const signaturePayload = Jws.decodePlainObjectPayload(message.authorization.signature);
          delete signaturePayload.encryptionCid;
          message.authorization.signature.payload = Encoder.stringToBase64Url(JSON.stringify(signaturePayload));

          const recordsWriteHandler = new RecordsWriteHandler({
            coreModules           : new CoreModuleRegistry(),
            dataStore,
            didResolver,
            eventLog,
            messageStore,
            validationStateReader : createTestValidationStateReader({ messageStore, dataStore }),
          });
          const writeReply = await recordsWriteHandler.handle({ tenant: alice.did, message, dataStream: dataStream! });

          expect(writeReply.status.code).toBe(400);
          expect(writeReply.status.detail).toContain(DwnErrorCode.RecordsWriteValidateIntegrityEncryptionCidMissing);
        });

        it('should 400 if a signed encryptionCid is present without `encryption`', async () => {
          const alice = await TestDataGenerator.generatePersona();
          TestStubGenerator.stubDidResolver(didResolver, [alice]);

          const moduleDefinition = emailModuleDefinition as ModuleDefinition;
          const module = moduleDefinition.module;
          const modulesConfig = await TestDataGenerator.generateModulesConfigure({
            author: alice,
            moduleDefinition
          });

          const modulesConfigureReply = await dwn.processMessage(alice.did, modulesConfig.message);
          expect(modulesConfigureReply.status.code).toBe(202);

          const messageBytes = Encoder.stringToBytes('encrypted message');
          const dataEncryptionInitializationVector = TestDataGenerator.randomBytes(16);
          const dataEncryptionKey = TestDataGenerator.randomBytes(32);
          const encryptedBytes = await Encryption.encrypt(
            ContentEncryptionAlgorithm.A256CTR, dataEncryptionKey, dataEncryptionInitializationVector, messageBytes
          );

          const encryptionInput: EncryptionInput = {
            initializationVector : dataEncryptionInitializationVector,
            key                  : dataEncryptionKey,
            keyEncryptionInputs  : [{
              algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
              derivationScheme : KeyDerivationScheme.ModulePath,
              keyId            : await Encryption.getKeyId(alice.encryptionKeyPair.publicJwk),
              publicKey        : alice.encryptionKeyPair.publicJwk,
            }],
          };
          const { message, dataStream } = await TestDataGenerator.generateRecordsWrite({
            author     : alice,
            data       : encryptedBytes,
            encryptionInput,
            module,
            modulePath : 'email',
            schema     : 'email',
          });

          delete message.encryption;

          const recordsWriteHandler = new RecordsWriteHandler({
            coreModules           : new CoreModuleRegistry(),
            dataStore,
            didResolver,
            eventLog,
            messageStore,
            validationStateReader : createTestValidationStateReader({ messageStore, dataStore }),
          });
          const writeReply = await recordsWriteHandler.handle({ tenant: alice.did, message, dataStream: dataStream! });

          expect(writeReply.status.code).toBe(400);
          expect(writeReply.status.detail).toContain(DwnErrorCode.RecordsWriteValidateIntegrityEncryptionCidMissing);
        });

        it('should return 400 if module is not normalized', async () => {
          const alice = await TestDataGenerator.generateDidKeyPersona();

          const moduleDefinition = emailModuleDefinition;

          // write a message into DB
          const recordsWrite = await TestDataGenerator.generateRecordsWrite({
            author     : alice,
            data       : new TextEncoder().encode('data1'),
            module     : 'example.com/',
            modulePath : 'email', // from email module
            schema     : moduleDefinition.types.email.schema
          });

          // overwrite module because #create auto-normalizes module
          recordsWrite.message.descriptor.module = 'example.com/';

          // Re-create auth because we altered the descriptor after signing
          const descriptorCid = await Cid.computeCid(recordsWrite.message.descriptor);
          const attestation = await RecordsWrite.createAttestation(descriptorCid);
          const signature = await RecordsWrite.createSignerSignature({
            recordId   : recordsWrite.message.recordId,
            contextId  : recordsWrite.message.contextId,
            descriptorCid,
            attestation,
            encryption : recordsWrite.message.encryption,
            signer     : Jws.createSigner(alice)
          });
          recordsWrite.message = {
            ...recordsWrite.message,
            attestation,
            authorization: { signature }
          };

          // Send records write message
          const reply = await dwn.processMessage(alice.did, recordsWrite.message, { dataStream: recordsWrite.dataStream });
          expect(reply.status.code).toBe(400);
          expect(reply.status.detail).toContain(DwnErrorCode.UrlModuleNotNormalized);
        });

        it('#359 - should not allow access of data by referencing `dataCid` in module authorized `RecordsWrite`', async () => {
          const alice = await TestDataGenerator.generateDidKeyPersona();
          const bob = await TestDataGenerator.generateDidKeyPersona();
          await TestDataGenerator.installDefaultTestModule(dwn, alice);

          // alice writes a private record
          const dataString = TestDataGenerator.randomString(DwnConstant.maxDataSizeAllowedToBeEncoded);
          const dataSize = dataString.length;
          const data = Encoder.stringToBytes(dataString);
          const dataCid = await Cid.computeDagPbCidFromBytes(data);

          const { message, dataStream } = await TestDataGenerator.generateRecordsWrite({
            author: alice,
            data,
          });

          const reply = await dwn.processMessage(alice.did, message, { dataStream });
          expect(reply.status.code).toBe(202);

          const moduleDefinition = socialMediaModuleDefinition;
          const module = moduleDefinition.module;

          // alice has a social media module that allows anyone to write and read images
          const modulesConfig = await TestDataGenerator.generateModulesConfigure({
            author: alice,
            moduleDefinition
          });
          const modulesConfigureReply = await dwn.processMessage(alice.did, modulesConfig.message);
          expect(modulesConfigureReply.status.code).toBe(202);

          // bob learns of metadata (ie. dataCid) of alice's secret data,
          // attempts to gain unauthorized access by writing to alice's DWN through open module referencing the dataCid without supplying the data
          // which he is allowed to do, the DWN will treat the operation as an initial-write or a record that has a later and different state.
          const imageRecordsWrite = await TestDataGenerator.generateRecordsWrite({
            author     : bob,
            module,
            modulePath : 'image',
            schema     : moduleDefinition.types.image.schema,
            dataFormat : 'image/jpeg',
            dataCid, // bob learns of, and references alice's secrete data's CID
            dataSize,
            recipient  : alice.did
          });
          const imageReply = await dwn.processMessage(alice.did, imageRecordsWrite.message);
          expect(imageReply.status.code).toBe(204); // allows write but is not readable or queryable

          // verify the record is not able to be read
          const bobRecordsReadData = await RecordsRead.create({
            filter: {
              recordId: imageRecordsWrite.message.recordId,
            },
            signer: Jws.createSigner(bob)
          });
          const bobRecordsReadReply = await dwn.processMessage(alice.did, bobRecordsReadData.message);
          expect(bobRecordsReadReply.status.code).toBe(404);

          // verify the record is not part of a query
          const bobRecordsQuery= await RecordsQuery.create({
            filter: {
              schema: moduleDefinition.types.image.schema,
            },
            signer: Jws.createSigner(bob)
          });
          const bobRecordsQueryReply = await dwn.processMessage(alice.did, bobRecordsQuery.message);
          expect(bobRecordsQueryReply.status.code).toBe(200);
          expect(bobRecordsQueryReply.entries).toHaveLength(0);

          //further sanity query for specific recordId
          const bobRecordsQueryRecordId = await RecordsQuery.create({
            filter: {
              recordId: imageRecordsWrite.message.recordId,
            },
            signer: Jws.createSigner(bob)
          });
          const bobRecordsQueryRecordIdReply = await dwn.processMessage(alice.did, bobRecordsQueryRecordId.message);
          expect(bobRecordsQueryRecordIdReply.status.code).toBe(200);
          expect(bobRecordsQueryRecordIdReply.entries).toHaveLength(0);

          // attempt update recordsWrite without data, this will reject
          const updateRecord = await RecordsWrite.createFrom({
            recordsWriteMessage : imageRecordsWrite.message,
            signer              : Jws.createSigner(bob),
            published           : true,
          });
          const updateRecordReply = await dwn.processMessage(alice.did, updateRecord.message);
          expect(updateRecordReply.status.code).toBe(400);
          expect(updateRecordReply.status.detail).toContain(DwnErrorCode.RecordsWriteMissingEncodedDataInPrevious);

          // sanity still can't query
          const bobRecordsQueryReply2 = await dwn.processMessage(alice.did, bobRecordsQuery.message);
          expect(bobRecordsQueryReply2.status.code).toBe(200);
          expect(bobRecordsQueryReply2.entries).toHaveLength(0);
        });

        it('#359 - should not allow access of data by referencing `dataCid` in module authorized `RecordsWrite` with large data', async () => {
          const alice = await TestDataGenerator.generateDidKeyPersona();
          const bob = await TestDataGenerator.generateDidKeyPersona();
          await TestDataGenerator.installDefaultTestModule(dwn, alice);

          // alice writes a private record
          const dataString = TestDataGenerator.randomString(DwnConstant.maxDataSizeAllowedToBeEncoded + 1);
          const dataSize = dataString.length;
          const data = Encoder.stringToBytes(dataString);
          const dataCid = await Cid.computeDagPbCidFromBytes(data);

          const { message, dataStream } = await TestDataGenerator.generateRecordsWrite({
            author: alice,
            data,
          });

          const reply = await dwn.processMessage(alice.did, message, { dataStream });
          expect(reply.status.code).toBe(202);

          const moduleDefinition = socialMediaModuleDefinition;
          const module = moduleDefinition.module;

          // alice has a social media module that allows anyone to write and read images
          const modulesConfig = await TestDataGenerator.generateModulesConfigure({
            author: alice,
            moduleDefinition
          });
          const modulesConfigureReply = await dwn.processMessage(alice.did, modulesConfig.message);
          expect(modulesConfigureReply.status.code).toBe(202);

          // bob learns of metadata (ie. dataCid) of alice's secret data,
          // attempts to gain unauthorized access by writing to alice's DWN through open module referencing the dataCid without supplying the data
          // which he is allowed to do, the DWN will treat the operation as an initial-write or a record that has a later and different state.
          const imageRecordsWrite = await TestDataGenerator.generateRecordsWrite({
            author     : bob,
            module,
            modulePath : 'image',
            schema     : moduleDefinition.types.image.schema,
            dataFormat : 'image/jpeg',
            dataCid, // bob learns of, and references alice's secrete data's CID
            dataSize,
            recipient  : alice.did
          });
          const imageReply = await dwn.processMessage(alice.did, imageRecordsWrite.message);
          expect(imageReply.status.code).toBe(204); // allows write but is not readable or queryable

          // verify the record is not able to be read
          const bobRecordsReadData = await RecordsRead.create({
            filter: {
              recordId: imageRecordsWrite.message.recordId,
            },
            signer: Jws.createSigner(bob)
          });
          const bobRecordsReadReply = await dwn.processMessage(alice.did, bobRecordsReadData.message);
          expect(bobRecordsReadReply.status.code).toBe(404);

          // verify the record is not part of a query
          const bobRecordsQuery= await RecordsQuery.create({
            filter: {
              schema: moduleDefinition.types.image.schema,
            },
            signer: Jws.createSigner(bob)
          });
          const bobRecordsQueryReply = await dwn.processMessage(alice.did, bobRecordsQuery.message);
          expect(bobRecordsQueryReply.status.code).toBe(200);
          expect(bobRecordsQueryReply.entries).toHaveLength(0);

          //further sanity query for specific recordId
          const bobRecordsQueryRecordId = await RecordsQuery.create({
            filter: {
              recordId: imageRecordsWrite.message.recordId,
            },
            signer: Jws.createSigner(bob)
          });
          const bobRecordsQueryRecordIdReply = await dwn.processMessage(alice.did, bobRecordsQueryRecordId.message);
          expect(bobRecordsQueryRecordIdReply.status.code).toBe(200);
          expect(bobRecordsQueryRecordIdReply.entries).toHaveLength(0);

          // attempt update recordsWrite without data, this will reject
          const updateRecord = await RecordsWrite.createFrom({
            recordsWriteMessage : imageRecordsWrite.message,
            signer              : Jws.createSigner(bob),
            published           : true,
          });
          const updateRecordReply = await dwn.processMessage(alice.did, updateRecord.message);
          expect(updateRecordReply.status.code).toBe(400);
          expect(updateRecordReply.status.detail).toContain(DwnErrorCode.RecordsWriteMissingDataInPrevious);

          // sanity still can't query
          const bobRecordsQueryReply2 = await dwn.processMessage(alice.did, bobRecordsQuery.message);
          expect(bobRecordsQueryReply2.status.code).toBe(200);
          expect(bobRecordsQueryReply2.entries).toHaveLength(0);
        });

        it('should allow record with or without schema if module does not require schema for a record type', async () => {
          // scenario: Alice's DWN has a module that allows anyone to write a record without schema

          // write a module definition that has a record type without schema
          const moduleDefinition = anyoneCollaborateModuleDefinition as ModuleDefinition;
          const alice = await TestDataGenerator.generateDidKeyPersona();

          const modulesConfig = await TestDataGenerator.generateModulesConfigure({
            author: alice,
            moduleDefinition
          });

          const modulesConfigureReply = await dwn.processMessage(alice.did, modulesConfig.message);
          expect(modulesConfigureReply.status.code).toBe(202);

          // write a `RecordsWrite` message without schema
          const data = TestDataGenerator.randomBytes(100);
          const dataStream = DataStream.fromBytes(data);
          const docWrite = await RecordsWrite.create(
            {
              module     : moduleDefinition.module,
              modulePath : 'doc',
              dataFormat : 'application/octet-stream',
              data,
              signer     : Jws.createSigner(alice)
            }
          );

          const writeReply = await dwn.processMessage(alice.did, docWrite.message, { dataStream });
          expect(writeReply.status.code).toBe(202);

          // write a `RecordsWrite` message with schema
          const data2 = TestDataGenerator.randomBytes(100);
          const data2Stream = DataStream.fromBytes(data2);
          const doc2Write = await RecordsWrite.create(
            {
              module     : moduleDefinition.module,
              modulePath : 'doc',
              schema     : TestDataGenerator.randomString(10),
              dataFormat : 'application/octet-stream',
              data       : data2,
              signer     : Jws.createSigner(alice)
            }
          );

          const write2Reply = await dwn.processMessage(alice.did, doc2Write.message, { dataStream: data2Stream });
          expect(write2Reply.status.code).toBe(202);

          // verify messages got written to the DB
          const recordsQuery = await RecordsQuery.create({
            filter : { modulePath: 'doc' },
            signer : Jws.createSigner(alice)
          });
          const recordsReadReply = await dwn.processMessage(alice.did, recordsQuery.message);
          expect(recordsReadReply.status.code).toBe(200);
          expect(recordsReadReply.entries).toHaveLength(2);
        });

        it('should allow authorization if module message size is within min and max size', async () => {
          const alice = await TestDataGenerator.generatePersona();
          TestStubGenerator.stubDidResolver(didResolver, [alice]);

          const moduleDefinition = {
            module    : 'http://blob-size.xyz',
            published : true,
            types     : {
              blob: {}
            },
            structure: {
              blob: {
                $size: {
                  min : 1,
                  max : 1000
                }
              }
            }
          };

          const module = moduleDefinition.module;
          const moduleConfig = await TestDataGenerator.generateModulesConfigure({
            author: alice,
            moduleDefinition,
          });

          const moduleConfigureReply = await dwn.processMessage(alice.did, moduleConfig.message);
          expect(moduleConfigureReply.status.code).toBe(202);

          // test min record size
          const data = TestDataGenerator.randomBytes(1);
          const testRecord = await TestDataGenerator.generateRecordsWrite({
            author     : alice,
            recipient  : alice.did,
            module,
            modulePath : 'blob',
            data
          });

          const reply = await dwn.processMessage(alice.did, testRecord.message, { dataStream: testRecord.dataStream });
          expect(reply.status.code).toBe(202);

          // test max record size
          const data2 = TestDataGenerator.randomBytes(1000);
          const testRecord2 = await TestDataGenerator.generateRecordsWrite({
            author     : alice,
            recipient  : alice.did,
            module,
            modulePath : 'blob',
            data       : data2
          });

          const reply2 = await dwn.processMessage(alice.did, testRecord2.message, { dataStream: testRecord2.dataStream });
          expect(reply2.status.code).toBe(202);

          // test beyond max size
          const data3 = TestDataGenerator.randomBytes(1001);
          const testRecord3 = await TestDataGenerator.generateRecordsWrite({
            author     : alice,
            recipient  : alice.did,
            module,
            modulePath : 'blob',
            data       : data3
          });

          const reply3 = await dwn.processMessage(alice.did, testRecord3.message, { dataStream: testRecord3.dataStream });
          expect(reply3.status.code).toBe(400);
          expect(reply3.status.detail).toContain(DwnErrorCode.ModuleAuthorizationMaxSizeInvalid);
        });

        it('should fail authorization if module message size is less than specified minimum size', async () => {
          const alice = await TestDataGenerator.generatePersona();
          TestStubGenerator.stubDidResolver(didResolver, [alice]);

          const moduleDefinition = {
            module    : 'http://blob-size.xyz',
            published : true,
            types     : {
              blob: {}
            },
            structure: {
              blob: {
                $size: {
                  min: 1000
                }
              }
            }
          };

          const module = moduleDefinition.module;
          const moduleConfig = await TestDataGenerator.generateModulesConfigure({
            author: alice,
            moduleDefinition,
          });

          const moduleConfigureReply = await dwn.processMessage(alice.did, moduleConfig.message);
          expect(moduleConfigureReply.status.code).toBe(202);

          const data = TestDataGenerator.randomBytes(999);
          const testRecord = await TestDataGenerator.generateRecordsWrite({
            author     : alice,
            recipient  : alice.did,
            module,
            modulePath : 'blob',
            data
          });

          const reply = await dwn.processMessage(alice.did, testRecord.message, { dataStream: testRecord.dataStream });
          expect(reply.status.code).toBe(400);
          expect(reply.status.detail).toContain(DwnErrorCode.ModuleAuthorizationMinSizeInvalid);

          // test valid min record size
          const data2 = TestDataGenerator.randomBytes(1000);
          const testRecord2 = await TestDataGenerator.generateRecordsWrite({
            author     : alice,
            recipient  : alice.did,
            module,
            modulePath : 'blob',
            data       : data2
          });

          const reply2 = await dwn.processMessage(alice.did, testRecord2.message, { dataStream: testRecord2.dataStream });
          expect(reply2.status.code).toBe(202);
        });

        it('should fail authorization if module message size is more than specified maximum size', async () => {
          const alice = await TestDataGenerator.generatePersona();
          TestStubGenerator.stubDidResolver(didResolver, [alice]);

          const moduleDefinition = {
            module    : 'http://blob-size.xyz',
            published : true,
            types     : {
              blob: {}
            },
            structure: {
              blob: {
                $size: {
                  max: 1000
                }
              }
            }
          };

          const module = moduleDefinition.module;
          const moduleConfig = await TestDataGenerator.generateModulesConfigure({
            author: alice,
            moduleDefinition,
          });

          const moduleConfigureReply = await dwn.processMessage(alice.did, moduleConfig.message);
          expect(moduleConfigureReply.status.code).toBe(202);

          const data = TestDataGenerator.randomBytes(1001);
          const testRecord = await TestDataGenerator.generateRecordsWrite({
            author     : alice,
            recipient  : alice.did,
            module,
            modulePath : 'blob',
            data
          });

          const reply = await dwn.processMessage(alice.did, testRecord.message, { dataStream: testRecord.dataStream });
          expect(reply.status.code).toBe(400);
          expect(reply.status.detail).toContain(DwnErrorCode.ModuleAuthorizationMaxSizeInvalid);

          // test valid max record size
          const data2 = TestDataGenerator.randomBytes(1000);
          const testRecord2 = await TestDataGenerator.generateRecordsWrite({
            author     : alice,
            recipient  : alice.did,
            module,
            modulePath : 'blob',
            data       : data2
          });

          const reply2 = await dwn.processMessage(alice.did, testRecord2.message, { dataStream: testRecord2.dataStream });
          expect(reply2.status.code).toBe(202);
        });

        it('should admit a write referencing a soft-deleted parent', async () => {
          // scenario:
          // 0. Alice installs a nested module foo -> bar -> baz
          // 1. Alice writes foo1
          // 2. Alice deletes foo1
          // 3. Alice tries to write a bar1 referencing the deleted foo and should succeed

          const alice = await TestDataGenerator.generateDidKeyPersona();

          const moduleDefinition = nestedModule as ModuleDefinition;

          // 0. Alice installs a nested module foo -> bar -> baz
          const modulesConfig = await TestDataGenerator.generateModulesConfigure({
            author: alice,
            moduleDefinition
          });
          const modulesConfigureReply = await dwn.processMessage(alice.did, modulesConfig.message);
          expect(modulesConfigureReply.status.code).toBe(202);

          // 1. Alice writes foo1
          const fooOptions = {
            author     : alice,
            module     : nestedModule.module,
            modulePath : 'foo',
            schema     : nestedModule.types.foo.schema,
            dataFormat : nestedModule.types.foo.dataFormats[0],
          };

          const foo1 = await TestDataGenerator.generateRecordsWrite(fooOptions);
          const foo1WriteResponse = await dwn.processMessage(alice.did, foo1.message, { dataStream: foo1.dataStream });
          expect(foo1WriteResponse.status.code).toBe(202);

          // 2. Alice deletes foo1
          const deleteFoo = await TestDataGenerator.generateRecordsDelete({
            author   : alice,
            recordId : foo1.message.recordId
          });
          const deleteFooReply = await dwn.processMessage(alice.did, deleteFoo.message);
          expect(deleteFooReply.status.code).toBe(202);

          // 3. Alice tries to write a bar1 referencing the deleted foo and should succeed
          const barOptions = {
            author          : alice,
            module          : nestedModule.module,
            modulePath      : 'foo/bar',
            schema          : nestedModule.types.bar.schema,
            dataFormat      : nestedModule.types.bar.dataFormats[0],
            parentContextId : foo1.message.contextId
          };
          const bar1 = await TestDataGenerator.generateRecordsWrite(barOptions);
          const bar1WriteResponse = await dwn.processMessage(alice.did, bar1.message, { dataStream: bar1.dataStream });
          expect(bar1WriteResponse.status.code).toBe(202);
        });

        it('should fail if a write references a mismatching parent that compared to the parent in the `contextId` ', async () => {
          // scenario:
          // 0. Alice installs a nested module foo -> bar -> baz
          // 1. Alice writes foo1
          // 2. Alice tries to write a bar1 referencing the foo1 in parentId, but contextId does not reference the same parent

          const alice = await TestDataGenerator.generateDidKeyPersona();

          const moduleDefinition = nestedModule as ModuleDefinition;

          // 0. Alice installs a nested module foo -> bar -> baz
          const modulesConfig = await TestDataGenerator.generateModulesConfigure({
            author: alice,
            moduleDefinition
          });
          const modulesConfigureReply = await dwn.processMessage(alice.did, modulesConfig.message);
          expect(modulesConfigureReply.status.code).toBe(202);

          // 1. Alice writes foo1
          const fooOptions = {
            author     : alice,
            module     : nestedModule.module,
            modulePath : 'foo',
            schema     : nestedModule.types.foo.schema,
            dataFormat : nestedModule.types.foo.dataFormats[0],
          };

          const foo1 = await TestDataGenerator.generateRecordsWrite(fooOptions);
          const foo1WriteResponse = await dwn.processMessage(alice.did, foo1.message, { dataStream: foo1.dataStream });
          expect(foo1WriteResponse.status.code).toBe(202);

          // 2. Alice tries to write a bar1 referencing the foo1 in parentId, but contextId does not reference the same parent
          const barOptions = {
            author          : alice,
            module          : nestedModule.module,
            modulePath      : 'foo/bar',
            schema          : nestedModule.types.bar.schema,
            dataFormat      : nestedModule.types.bar.dataFormats[0],
            parentContextId : foo1.message.contextId
          };
          const bar1 = await TestDataGenerator.generateRecordsWrite(barOptions);

          // replace the contextId with a different parent
          const contextIdSegments = bar1.message.contextId!.split(`/`);
          contextIdSegments[1] = 'differentParent';
          bar1.message.contextId = contextIdSegments.join(`/`);

          // resign the message
          const recordId = await RecordsWrite.getEntryId(alice.did, bar1.message.descriptor);
          const descriptorCid = await Cid.computeCid(bar1.message.descriptor);
          const signature = await RecordsWrite.createSignerSignature({
            recordId,
            contextId   : bar1.message.contextId,
            descriptorCid,
            encryption  : undefined,
            attestation : undefined,
            signer      : Jws.createSigner(alice)
          });
          bar1.message.recordId = recordId;
          bar1.message.authorization = { signature };

          const bar1WriteResponse = await dwn.processMessage(alice.did, bar1.message);
          expect(bar1WriteResponse.status.code).toBe(400);
          expect(bar1WriteResponse.status.detail).toContain(DwnErrorCode.ModuleAuthorizationIncorrectContextId);
        });
      });

      describe('grant based writes', () => {
        describe('module records', () => {
          it('allows writes of module records with matching module grant scopes', async () => {
            // scenario: Alice gives Bob a grant to read all records in the module
            //           Bob invokes that grant to write a module record.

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

            // Alice gives Bob a permission grant
            const permissionGrant = await PermissionsModule.createGrant({
              signer      : Jws.createSigner(alice),
              grantedTo   : bob.did,
              dateExpires : Time.createOffsetTimestamp({ seconds: 60 * 60 * 24 }), // 24 hours
              scope       : {
                interface : DwnInterfaceName.Records,
                method    : DwnMethodName.Write,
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

            // Bob invokes the grant in order to write a record to the module
            const { recordsWrite, dataStream } = await TestDataGenerator.generateRecordsWrite({
              author            : bob,
              module            : moduleDefinition.module,
              modulePath        : 'foo',
              permissionGrantId : permissionGrant.recordsWrite.message.recordId,
            });
            const recordsWriteReply = await dwn.processMessage(alice.did, recordsWrite.message, { dataStream });
            expect(recordsWriteReply.status.code).toBe(202);
          });

          it('rejects writes of module records with mismatching module grant scopes', async () => {
            // scenario: Alice gives Bob a grant to write to a module. Bob tries and fails to
            //           invoke the grant to write to another module.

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

            // Alice gives Bob a permission grant with a different module than what Bob will try to write to
            const permissionGrant = await PermissionsModule.createGrant({
              signer      : Jws.createSigner(alice),
              grantedTo   : bob.did,
              dateExpires : Time.createOffsetTimestamp({ seconds: 60 * 60 * 24 }), // 24 hours
              scope       : {
                interface : DwnInterfaceName.Records,
                method    : DwnMethodName.Write,
                module    : 'some-other-module',
              }
            });
            const grantDataStream = DataStream.fromBytes(permissionGrant.permissionGrantBytes);
            const permissionGrantWriteReply = await dwn.processMessage(
              alice.did,
              permissionGrant.recordsWrite.message,
              { dataStream: grantDataStream }
            );
            expect(permissionGrantWriteReply.status.code).toBe(202);

            // Bob invokes the grant, failing to write to a different module than the grant allows
            const { recordsWrite, dataStream } = await TestDataGenerator.generateRecordsWrite({
              author            : bob,
              module            : moduleDefinition.module,
              modulePath        : 'foo',
              permissionGrantId : permissionGrant.recordsWrite.message.recordId,
            });
            const recordsWriteReply = await dwn.processMessage(alice.did, recordsWrite.message, { dataStream });
            expect(recordsWriteReply.status.code).toBe(401);
            expect(recordsWriteReply.status.detail).toContain(DwnErrorCode.RecordsGrantAuthorizationScopeModuleMismatch);
          });

          it('allows writes of module records with matching contextId grant scopes', async () => {
            // scenario: Alice gives Bob a grant to write to a specific contextId.
            //           Bob invokes that grant to write a record in the allowed contextId.

            const alice = await TestDataGenerator.generateDidKeyPersona();
            const bob = await TestDataGenerator.generateDidKeyPersona();

            const moduleDefinition = emailModuleDefinition as ModuleDefinition;

            // Alice installs the module
            const modulesConfig = await TestDataGenerator.generateModulesConfigure({
              author: alice,
              moduleDefinition
            });
            const modulesConfigureReply = await dwn.processMessage(alice.did, modulesConfig.message);
            expect(modulesConfigureReply.status.code).toBe(202);

            // Alice creates the context that she will give Bob access to
            const alicesRecordsWrite = await TestDataGenerator.generateRecordsWrite({
              author     : alice,
              data       : new TextEncoder().encode('data1'),
              module     : moduleDefinition.module,
              modulePath : 'email',
              schema     : moduleDefinition.types.email.schema,
              dataFormat : moduleDefinition.types.email.dataFormats![0],
            });
            const alicesRecordsWriteReply =
              await dwn.processMessage(alice.did, alicesRecordsWrite.message, { dataStream: alicesRecordsWrite.dataStream });
            expect(alicesRecordsWriteReply.status.code).toBe(202);

            // Alice gives Bob a permission grant
            const permissionGrant = await PermissionsModule.createGrant({
              signer      : Jws.createSigner(alice),
              grantedTo   : bob.did,
              dateExpires : Time.createOffsetTimestamp({ seconds: 60 * 60 * 24 }), // 24 hours
              scope       : {
                interface : DwnInterfaceName.Records,
                method    : DwnMethodName.Write,
                module    : moduleDefinition.module,
                contextId : alicesRecordsWrite.message.contextId,
              }
            });
            const grantDataStream = DataStream.fromBytes(permissionGrant.permissionGrantBytes);
            const permissionGrantWriteReply = await dwn.processMessage(
              alice.did,
              permissionGrant.recordsWrite.message,
              { dataStream: grantDataStream }
            );
            expect(permissionGrantWriteReply.status.code).toBe(202);

            // Bob invokes the grant in order to write a record to the module
            const bobsRecordsWrite = await TestDataGenerator.generateRecordsWrite({
              author            : bob,
              module            : moduleDefinition.module,
              modulePath        : 'email/email',
              schema            : moduleDefinition.types.email.schema,
              dataFormat        : moduleDefinition.types.email.dataFormats![0],
              parentContextId   : alicesRecordsWrite.message.contextId,
              permissionGrantId : permissionGrant.recordsWrite.message.recordId,
            });
            const bobsRecordsWriteReply = await dwn.processMessage(alice.did, bobsRecordsWrite.message, { dataStream: bobsRecordsWrite.dataStream });
            expect(bobsRecordsWriteReply.status.code).toBe(202);
          });

          it('rejects writes of module records with mismatching contextId grant scopes', async () => {
            // scenario: Alice gives Bob a grant to write to a specific contextId. Bob tries and fails to
            //           invoke the grant to write to another contextId.

            const alice = await TestDataGenerator.generateDidKeyPersona();
            const bob = await TestDataGenerator.generateDidKeyPersona();

            const moduleDefinition = emailModuleDefinition as ModuleDefinition;

            // Alice installs the module
            const modulesConfig = await TestDataGenerator.generateModulesConfigure({
              author: alice,
              moduleDefinition
            });
            const modulesConfigureReply = await dwn.processMessage(alice.did, modulesConfig.message);
            expect(modulesConfigureReply.status.code).toBe(202);

            // Alice creates the context that she will give Bob access to
            const alicesRecordsWrite = await TestDataGenerator.generateRecordsWrite({
              author     : alice,
              data       : new TextEncoder().encode('data1'),
              module     : moduleDefinition.module,
              modulePath : 'email',
              schema     : moduleDefinition.types.email.schema,
              dataFormat : moduleDefinition.types.email.dataFormats![0],
            });
            const alicesRecordsWriteReply =
              await dwn.processMessage(alice.did, alicesRecordsWrite.message, { dataStream: alicesRecordsWrite.dataStream });
            expect(alicesRecordsWriteReply.status.code).toBe(202);

            // Alice gives Bob a permission grant
            const permissionGrant = await PermissionsModule.createGrant({
              signer      : Jws.createSigner(alice),
              grantedTo   : bob.did,
              dateExpires : Time.createOffsetTimestamp({ seconds: 60 * 60 * 24 }), // 24 hours
              scope       : {
                interface : DwnInterfaceName.Records,
                method    : DwnMethodName.Write,
                module    : moduleDefinition.module,
                contextId : await TestDataGenerator.randomCborSha256Cid(), // different contextId than what Bob will try to write to
              }
            });
            const grantDataStream = DataStream.fromBytes(permissionGrant.permissionGrantBytes);
            const permissionGrantWriteReply = await dwn.processMessage(
              alice.did,
              permissionGrant.recordsWrite.message,
              { dataStream: grantDataStream }
            );
            expect(permissionGrantWriteReply.status.code).toBe(202);

            // Bob invokes the grant in order to write a record to the module
            const bobsRecordsWrite = await TestDataGenerator.generateRecordsWrite({
              author            : bob,
              module            : moduleDefinition.module,
              modulePath        : 'email/email',
              schema            : moduleDefinition.types.email.schema,
              dataFormat        : moduleDefinition.types.email.dataFormats![0],
              parentContextId   : alicesRecordsWrite.message.contextId,
              permissionGrantId : permissionGrant.recordsWrite.message.recordId,
            });
            const bobsRecordsWriteReply = await dwn.processMessage(alice.did, bobsRecordsWrite.message, { dataStream: bobsRecordsWrite.dataStream });
            expect(bobsRecordsWriteReply.status.code).toBe(401);
            expect(bobsRecordsWriteReply.status.detail).toContain(DwnErrorCode.RecordsGrantAuthorizationScopeContextIdMismatch);
          });

          it('allows writes of module records with matching modulePath grant scopes', async () => {
            // scenario: Alice gives Bob a grant to write to a specific modulePath.
            //           Bob invokes that grant to write a record in the allowed modulePath.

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

            // Alice gives Bob a permission grant
            const permissionGrant = await PermissionsModule.createGrant({
              signer      : Jws.createSigner(alice),
              grantedTo   : bob.did,
              dateExpires : Time.createOffsetTimestamp({ seconds: 60 * 60 * 24 }), // 24 hours
              scope       : {
                interface  : DwnInterfaceName.Records,
                method     : DwnMethodName.Write,
                module     : moduleDefinition.module,
                modulePath : 'foo',
              }
            });
            const grantDataStream = DataStream.fromBytes(permissionGrant.permissionGrantBytes);
            const permissionGrantWriteReply = await dwn.processMessage(
              alice.did,
              permissionGrant.recordsWrite.message,
              { dataStream: grantDataStream }
            );
            expect(permissionGrantWriteReply.status.code).toBe(202);

            // Bob invokes the grant in order to write a record to the module
            const bobsRecordsWrite = await TestDataGenerator.generateRecordsWrite({
              author            : bob,
              module            : moduleDefinition.module,
              modulePath        : 'foo',
              permissionGrantId : permissionGrant.recordsWrite.message.recordId,
            });
            const bobsRecordsWriteReply = await dwn.processMessage(alice.did, bobsRecordsWrite.message, { dataStream: bobsRecordsWrite.dataStream });
            expect(bobsRecordsWriteReply.status.code).toBe(202);
          });

          it('rejects writes of module records with mismatching modulePath grant scopes', async () => {
            // scenario: Alice gives Bob a grant to write to a specific modulePath. Bob tries and fails to
            //           invoke the grant to write to another modulePath.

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

            // Alice gives Bob a permission grant
            const permissionGrant = await PermissionsModule.createGrant({
              signer      : Jws.createSigner(alice),
              grantedTo   : bob.did,
              dateExpires : Time.createOffsetTimestamp({ seconds: 60 * 60 * 24 }), // 24 hours
              scope       : {
                interface  : DwnInterfaceName.Records,
                method     : DwnMethodName.Write,
                module     : moduleDefinition.module,
                modulePath : 'some-other-module-path',
              }
            });
            const grantDataStream = DataStream.fromBytes(permissionGrant.permissionGrantBytes);
            const permissionGrantWriteReply = await dwn.processMessage(
              alice.did,
              permissionGrant.recordsWrite.message,
              { dataStream: grantDataStream }
            );
            expect(permissionGrantWriteReply.status.code).toBe(202);

            // Bob invokes the grant in order to write a record to the module
            const bobsRecordsWrite = await TestDataGenerator.generateRecordsWrite({
              author            : bob,
              module            : moduleDefinition.module,
              modulePath        : 'foo',
              permissionGrantId : permissionGrant.recordsWrite.message.recordId,
            });
            const bobsRecordsWriteReply = await dwn.processMessage(alice.did, bobsRecordsWrite.message, { dataStream: bobsRecordsWrite.dataStream });
            expect(bobsRecordsWriteReply.status.code).toBe(401);
            expect(bobsRecordsWriteReply.status.detail).toContain(DwnErrorCode.RecordsGrantAuthorizationScopeModulePathMismatch);
          });
        });

        describe('grant condition published', () => {
          it('Rejects unpublished records if grant condition `published` === required', async () => {
            // scenario: Alice gives Bob a grant with condition `published` === required.
            //           Bob is able to write a public record but not able to write an unpublished record.

            const alice = await TestDataGenerator.generateDidKeyPersona();
            const bob = await TestDataGenerator.generateDidKeyPersona();

            // Alice installs a module
            const moduleDefinition = minimalModuleDefinition;
            const modulesConfig = await TestDataGenerator.generateModulesConfigure({
              author: alice,
              moduleDefinition,
            });
            const modulesConfigureReply = await dwn.processMessage(alice.did, modulesConfig.message);
            expect(modulesConfigureReply.status.code).toBe(202);

            // Alice creates a grant for Bob with `published` === required
            const permissionGrant = await PermissionsModule.createGrant({
              signer      : Jws.createSigner(alice),
              grantedTo   : bob.did,
              dateExpires : Time.createOffsetTimestamp({ seconds: 60 * 60 * 24 }), // 24 hours
              scope       : {
                interface : DwnInterfaceName.Records,
                method    : DwnMethodName.Write,
                module    : moduleDefinition.module,
              },
              conditions: {
                publication: PermissionConditionPublication.Required,
              }
            });
            const grantDataStream = DataStream.fromBytes(permissionGrant.permissionGrantBytes);
            const permissionGrantWriteReply = await dwn.processMessage(
              alice.did,
              permissionGrant.recordsWrite.message,
              { dataStream: grantDataStream }
            );
            expect(permissionGrantWriteReply.status.code).toBe(202);

            const permissionGrantId = permissionGrant.recordsWrite.message.recordId;

            // Bob is able to write a published record
            const publishedRecordsWrite = await TestDataGenerator.generateRecordsWrite({
              author     : bob,
              module     : moduleDefinition.module,
              modulePath : 'foo',
              published  : true,
              permissionGrantId
            });
            const publishedRecordsWriteReply = await dwn.processMessage(
              alice.did,
              publishedRecordsWrite.message,
              { dataStream: publishedRecordsWrite.dataStream }
            );
            expect(publishedRecordsWriteReply.status.code).toBe(202);

            // Bob is not able to write an unpublished record
            const unpublishedRecordsWrite = await TestDataGenerator.generateRecordsWrite({
              author     : bob,
              module     : moduleDefinition.module,
              modulePath : 'foo',
              published  : false,
              permissionGrantId
            });
            const unpublishedRecordsWriteReply =
              await dwn.processMessage(alice.did, unpublishedRecordsWrite.message, { dataStream: unpublishedRecordsWrite.dataStream });
            expect(unpublishedRecordsWriteReply.status.code).toBe(401);
            expect(unpublishedRecordsWriteReply.status.detail).toContain(DwnErrorCode.RecordsGrantAuthorizationConditionPublicationRequired);
          });

          it('Rejects published records if grant condition `published` === prohibited', async () => {
            // scenario: Alice gives Bob a grant with condition `published` === prohibited.
            //           Bob is able to write a unpublished record but not able to write a public record.

            const alice = await TestDataGenerator.generateDidKeyPersona();
            const bob = await TestDataGenerator.generateDidKeyPersona();

            // Alice installs a module
            const moduleDefinition = minimalModuleDefinition;
            const modulesConfig = await TestDataGenerator.generateModulesConfigure({
              author: alice,
              moduleDefinition,
            });
            const modulesConfigureReply = await dwn.processMessage(alice.did, modulesConfig.message);
            expect(modulesConfigureReply.status.code).toBe(202);

            // Alice creates a grant for Bob with `published` === prohibited
            const permissionGrant = await PermissionsModule.createGrant({
              signer      : Jws.createSigner(alice),
              grantedTo   : bob.did,
              dateExpires : Time.createOffsetTimestamp({ seconds: 60 * 60 * 24 }), // 24 hours
              scope       : {
                interface : DwnInterfaceName.Records,
                method    : DwnMethodName.Write,
                module    : moduleDefinition.module,
              },
              conditions: {
                publication: PermissionConditionPublication.Prohibited
              }
            });
            const grantDataStream = DataStream.fromBytes(permissionGrant.permissionGrantBytes);
            const permissionGrantWriteReply = await dwn.processMessage(
              alice.did,
              permissionGrant.recordsWrite.message,
              { dataStream: grantDataStream }
            );
            expect(permissionGrantWriteReply.status.code).toBe(202);

            const permissionGrantId = permissionGrant.recordsWrite.message.recordId;

            // Bob not is able to write a published record
            const publishedRecordsWrite = await TestDataGenerator.generateRecordsWrite({
              author     : bob,
              module     : moduleDefinition.module,
              modulePath : 'foo',
              published  : true,
              permissionGrantId
            });
            const publishedRecordsWriteReply = await dwn.processMessage(
              alice.did,
              publishedRecordsWrite.message,
              { dataStream: publishedRecordsWrite.dataStream }
            );
            expect(publishedRecordsWriteReply.status.code).toBe(401);
            expect(publishedRecordsWriteReply.status.detail).toContain(DwnErrorCode.RecordsGrantAuthorizationConditionPublicationProhibited);

            // Bob is able to write an unpublished record
            const unpublishedRecordsWrite = await TestDataGenerator.generateRecordsWrite({
              author     : bob,
              module     : moduleDefinition.module,
              modulePath : 'foo',
              published  : false,
              permissionGrantId
            });
            const unpublishedRecordsWriteReply =
              await dwn.processMessage(alice.did, unpublishedRecordsWrite.message, { dataStream: unpublishedRecordsWrite.dataStream });
            expect(unpublishedRecordsWriteReply.status.code).toBe(202);
          });

          it('Allows both published and unpublished records if grant condition `published` is undefined', async () => {
            // scenario: Alice gives Bob a grant without condition `published`.
            //           Bob is able to write both an unpublished record and a published record.

            const alice = await TestDataGenerator.generateDidKeyPersona();
            const bob = await TestDataGenerator.generateDidKeyPersona();

            // Alice installs a module
            const moduleDefinition = minimalModuleDefinition;
            const modulesConfig = await TestDataGenerator.generateModulesConfigure({
              author: alice,
              moduleDefinition,
            });
            const modulesConfigureReply = await dwn.processMessage(alice.did, modulesConfig.message);
            expect(modulesConfigureReply.status.code).toBe(202);

            // Alice creates a grant for Bob with `published` === prohibited
            const permissionGrant = await PermissionsModule.createGrant({
              signer      : Jws.createSigner(alice),
              grantedTo   : bob.did,
              dateExpires : Time.createOffsetTimestamp({ seconds: 60 * 60 * 24 }), // 24 hours
              scope       : {
                interface : DwnInterfaceName.Records,
                method    : DwnMethodName.Write,
                module    : moduleDefinition.module,
              },
              conditions: {
                // publication: '', // intentionally undefined
              }
            });
            const grantDataStream = DataStream.fromBytes(permissionGrant.permissionGrantBytes);
            const permissionGrantWriteReply = await dwn.processMessage(
              alice.did,
              permissionGrant.recordsWrite.message,
              { dataStream: grantDataStream }
            );
            expect(permissionGrantWriteReply.status.code).toBe(202);

            const permissionGrantId = permissionGrant.recordsWrite.message.recordId;

            // Bob is able to write a published record
            const publishedRecordsWrite = await TestDataGenerator.generateRecordsWrite({
              author     : bob,
              module     : moduleDefinition.module,
              modulePath : 'foo',
              published  : true,
              permissionGrantId
            });
            const publishedRecordsWriteReply = await dwn.processMessage(
              alice.did,
              publishedRecordsWrite.message,
              { dataStream: publishedRecordsWrite.dataStream }
            );
            expect(publishedRecordsWriteReply.status.code).toBe(202);

            // Bob is able to write an unpublished record
            const unpublishedRecordsWrite = await TestDataGenerator.generateRecordsWrite({
              author     : bob,
              module     : moduleDefinition.module,
              modulePath : 'foo',
              published  : false,
              permissionGrantId
            });
            const unpublishedRecordsWriteReply =
              await dwn.processMessage(alice.did, unpublishedRecordsWrite.message, { dataStream: unpublishedRecordsWrite.dataStream });
            expect(unpublishedRecordsWriteReply.status.code).toBe(202);
          });
        });
      });

      it('should return 400 if dataStream is not provided and dataStore does not contain dataCid', async () => {
        // scenario: A sync writes a pruned initial RecordsWrite, without a `dataStream`. Alice does another regular
        // RecordsWrite for the same record, referencing the same `dataCid` but omitting the `dataStream`.

        // Pruned RecordsWrite
        // Data large enough to use the DataStore
        const alice = await TestDataGenerator.generateDidKeyPersona();
        await TestDataGenerator.installDefaultTestModule(dwn, alice);
        const data = TestDataGenerator.randomBytes(DwnConstant.maxDataSizeAllowedToBeEncoded + 1);
        const prunedRecordsWrite = await TestDataGenerator.generateRecordsWrite({
          author    : alice,
          published : false,
          data,
        });
        const prunedRecordsWriteReply = await dwn.processMessage(alice.did, prunedRecordsWrite.message);
        expect(prunedRecordsWriteReply.status.code).toBe(204);

        // Update record to published, omitting dataStream
        const recordsWrite = await TestDataGenerator.generateFromRecordsWrite({
          author        : alice,
          existingWrite : prunedRecordsWrite.recordsWrite,
          published     : true,
          data,
        });
        const recordsWriteReply = await dwn.processMessage(alice.did, recordsWrite.message);
        expect(recordsWriteReply.status.code).toBe(400);
        expect(recordsWriteReply.status.detail).toContain(DwnErrorCode.RecordsWriteMissingDataInPrevious);
      });

      it('should return 400 if dataStream is not provided and previous message does not contain encodedData', async () => {
        // scenario: A sync writes a pruned initial RecordsWrite, without a `dataStream`. Alice does another regular
        // RecordsWrite for the same record, referencing the same `dataCid` but omitting the `dataStream`.

        // Pruned RecordsWrite
        // Data that would be encoded within the message
        const alice = await TestDataGenerator.generateDidKeyPersona();
        await TestDataGenerator.installDefaultTestModule(dwn, alice);
        const data = TestDataGenerator.randomBytes(DwnConstant.maxDataSizeAllowedToBeEncoded);
        const prunedRecordsWrite = await TestDataGenerator.generateRecordsWrite({
          author    : alice,
          published : false,
          data,
        });
        const prunedRecordsWriteReply = await dwn.processMessage(alice.did, prunedRecordsWrite.message);
        expect(prunedRecordsWriteReply.status.code).toBe(204);

        // Update record to published, omitting dataStream
        const recordsWrite = await TestDataGenerator.generateFromRecordsWrite({
          author        : alice,
          existingWrite : prunedRecordsWrite.recordsWrite,
          published     : true,
          data,
        });
        const recordsWriteReply = await dwn.processMessage(alice.did, recordsWrite.message);
        expect(recordsWriteReply.status.code).toBe(400);
        expect(recordsWriteReply.status.detail).toContain(DwnErrorCode.RecordsWriteMissingEncodedDataInPrevious);
      });

      it('should return 400 if attempting a write after a delete', async () => {
        const author = await TestDataGenerator.generatePersona();
        const tenant = author.did;

        TestStubGenerator.stubDidResolver(didResolver, [author]);
        await TestDataGenerator.installDefaultTestModule(dwn, author);

        const { message, dataStream } = await TestDataGenerator.generateRecordsWrite({
          author,
          data      : TestDataGenerator.randomBytes(DwnConstant.maxDataSizeAllowedToBeEncoded),
          published : false
        });

        const initialWriteReply = await dwn.processMessage(tenant, message, { dataStream });
        expect(initialWriteReply.status.code).toBe(202);

        const recordsDelete = await RecordsDelete.create({
          recordId : message.recordId,
          signer   : Jws.createSigner(author),
        });
        const deleteReply = await dwn.processMessage(tenant, recordsDelete.message);
        expect(deleteReply.status.code).toBe(202);

        const newDataBytes = TestDataGenerator.randomBytes(100);
        const newInvalidWrite = await RecordsWrite.createFrom({
          recordsWriteMessage : message,
          signer              : Jws.createSigner(author),
          data                : newDataBytes
        });

        const newInvalidWriteReply = await dwn.processMessage(tenant, newInvalidWrite.message, { dataStream: DataStream.fromBytes(newDataBytes) });
        expect(newInvalidWriteReply.status.code).toBe(400);
        expect(newInvalidWriteReply.status.detail).toContain(DwnErrorCode.RecordsWriteNotAllowedAfterDelete);
      });

      it('should not allow referencing data across tenants', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        const bob = await TestDataGenerator.generateDidKeyPersona();
        await TestDataGenerator.installDefaultTestModule(dwn, alice);
        await TestDataGenerator.installDefaultTestModule(dwn, bob);
        const data = Encoder.stringToBytes('test');
        const dataCid = await Cid.computeDagPbCidFromBytes(data);
        const encodedData = Encoder.bytesToBase64Url(data);

        // alice writes data to her DWN
        const aliceWriteData = await TestDataGenerator.generateRecordsWrite({
          author: alice,
          data
        });
        const aliceWriteReply = await dwn.processMessage(alice.did, aliceWriteData.message, { dataStream: aliceWriteData.dataStream });
        expect(aliceWriteReply.status.code).toBe(202);

        const aliceQueryWriteAfterAliceWriteData = await TestDataGenerator.generateRecordsQuery({
          author : alice,
          filter : { recordId: aliceWriteData.message.recordId }
        });
        const aliceQueryWriteAfterAliceWriteReply = await dwn.processMessage(alice.did, aliceQueryWriteAfterAliceWriteData.message);
        expect(aliceQueryWriteAfterAliceWriteReply.status.code).toBe(200);
        expect(aliceQueryWriteAfterAliceWriteReply.entries).toHaveLength(1);
        expect(aliceQueryWriteAfterAliceWriteReply.entries![0].encodedData).toBe(encodedData);

        // bob learns of the CID of data of alice and tries to gain unauthorized access by referencing it in his own DWN
        const bobWriteData = await TestDataGenerator.generateRecordsWrite({
          author   : bob,
          dataCid,
          dataSize : 4
        });
        const bobWriteReply = await dwn.processMessage(bob.did, bobWriteData.message); // intentionally missing data stream
        expect(bobWriteReply.status.code).toBe(204); // NOTE: allows write here but does not allow read or query later

        const aliceQueryWriteAfterBobWriteData = await TestDataGenerator.generateRecordsQuery({
          author : alice,
          filter : { recordId: aliceWriteData.message.recordId }
        });
        const aliceQueryWriteAfterBobWriteReply = await dwn.processMessage(alice.did, aliceQueryWriteAfterBobWriteData.message);
        expect(aliceQueryWriteAfterBobWriteReply.status.code).toBe(200);
        expect(aliceQueryWriteAfterBobWriteReply.entries).toHaveLength(1);
        expect(aliceQueryWriteAfterBobWriteReply.entries![0].encodedData).toBe(encodedData);

        // verify that bob has not gained access to alice's data
        const bobQueryAfterBobWriteData = await TestDataGenerator.generateRecordsQuery({
          author : bob,
          filter : { recordId: bobWriteData.message.recordId }
        });
        const bobQueryAfterBobWriteReply = await dwn.processMessage(bob.did, bobQueryAfterBobWriteData.message);
        expect(bobQueryAfterBobWriteReply.status.code).toBe(200);
        expect(bobQueryAfterBobWriteReply.entries).toHaveLength(0);
      });

      describe('encodedData threshold', () => {
        it('should call cloneAndAddEncodedData if dataSize is less than or equal to the threshold', async () => {
          const alice = await TestDataGenerator.generateDidKeyPersona();
          await TestDataGenerator.installDefaultTestModule(dwn, alice);
          const dataBytes = TestDataGenerator.randomBytes(DwnConstant.maxDataSizeAllowedToBeEncoded);
          const { message, dataStream } = await TestDataGenerator.generateRecordsWrite({ author: alice, data: dataBytes });
          const processEncoded = sinon.spy(RecordsWriteHandler.prototype as any, 'cloneAndAddEncodedData');

          const writeMessage = await dwn.processMessage(alice.did, message, { dataStream });
          expect(writeMessage.status.code).toBe(202);
          sinon.assert.calledOnce(processEncoded);
        });

        it('should not call cloneAndAddEncodedData if dataSize is greater than the threshold', async () => {
          const alice = await TestDataGenerator.generateDidKeyPersona();
          await TestDataGenerator.installDefaultTestModule(dwn, alice);
          const dataBytes = TestDataGenerator.randomBytes(DwnConstant.maxDataSizeAllowedToBeEncoded + 1);
          const { message, dataStream } = await TestDataGenerator.generateRecordsWrite({ author: alice, data: dataBytes });
          const processEncoded = sinon.spy(RecordsWriteHandler.prototype as any, 'cloneAndAddEncodedData');

          const writeMessage = await dwn.processMessage(alice.did, message, { dataStream });
          expect(writeMessage.status.code).toBe(202);
          sinon.assert.notCalled(processEncoded);
        });

        it('should have encodedData field if dataSize is less than or equal to the threshold', async () => {
          const alice = await TestDataGenerator.generateDidKeyPersona();
          await TestDataGenerator.installDefaultTestModule(dwn, alice);
          const dataBytes = TestDataGenerator.randomBytes(DwnConstant.maxDataSizeAllowedToBeEncoded);
          const { message, dataStream } = await TestDataGenerator.generateRecordsWrite({ author: alice, data: dataBytes });

          const writeMessage = await dwn.processMessage(alice.did, message, { dataStream });
          expect(writeMessage.status.code).toBe(202);
          const messageCid = await Message.getCid(message);

          const storedMessage = await messageStore.get(alice.did, messageCid);
          expect((storedMessage as RecordsQueryReplyEntry).encodedData).toBeDefined();
        });

        it('should not have encodedData field if dataSize greater than threshold', async () => {
          const alice = await TestDataGenerator.generateDidKeyPersona();
          await TestDataGenerator.installDefaultTestModule(dwn, alice);
          const dataBytes = TestDataGenerator.randomBytes(DwnConstant.maxDataSizeAllowedToBeEncoded + 1);
          const { message, dataStream } = await TestDataGenerator.generateRecordsWrite({ author: alice, data: dataBytes });

          const writeMessage = await dwn.processMessage(alice.did, message, { dataStream });
          expect(writeMessage.status.code).toBe(202);
          const messageCid = await Message.getCid(message);

          const storedMessage = await messageStore.get(alice.did, messageCid);
          expect((storedMessage as RecordsQueryReplyEntry).encodedData).toBeUndefined();
        });

        it('should retain original RecordsWrite message but without the encodedData if data is under threshold', async () => {
          const alice = await TestDataGenerator.generateDidKeyPersona();
          await TestDataGenerator.installDefaultTestModule(dwn, alice);
          const dataBytes = TestDataGenerator.randomBytes(DwnConstant.maxDataSizeAllowedToBeEncoded);
          const { message, dataStream } = await TestDataGenerator.generateRecordsWrite({ author: alice, data: dataBytes });

          const writeMessage = await dwn.processMessage(alice.did, message, { dataStream });
          expect(writeMessage.status.code).toBe(202);
          const messageCid = await Message.getCid(message);

          const storedMessage = await messageStore.get(alice.did, messageCid);
          expect((storedMessage as RecordsQueryReplyEntry).encodedData).toBeDefined();

          const updatedDataBytes = TestDataGenerator.randomBytes(DwnConstant.maxDataSizeAllowedToBeEncoded);
          const newWrite = await RecordsWrite.createFrom({
            recordsWriteMessage : message,
            published           : true,
            signer              : Jws.createSigner(alice),
            data                : updatedDataBytes,
          });

          const updateDataStream = DataStream.fromBytes(updatedDataBytes);

          const writeMessage2 = await dwn.processMessage(alice.did, newWrite.message, { dataStream: updateDataStream });
          expect(writeMessage2.status.code).toBe(202);

          const originalWrite = await messageStore.get(alice.did, messageCid);
          expect((originalWrite as RecordsQueryReplyEntry).encodedData).toBeUndefined();

          const newestWrite = await messageStore.get(alice.did, await Message.getCid(newWrite.message));
          expect((newestWrite as RecordsQueryReplyEntry).encodedData).toBeDefined();
        });
      });
    });

    describe('authorization validation tests', () => {
      it('should return 400 if `recordId` in payload of the message signature mismatches with `recordId` in the message', async () => {
        const { author, message, recordsWrite, dataStream } = await TestDataGenerator.generateRecordsWrite();

        // replace signature with mismatching `recordId`, even though signature is still valid
        const signaturePayload = { ...recordsWrite.signaturePayload };
        signaturePayload.recordId = await TestDataGenerator.randomCborSha256Cid(); // make recordId mismatch in authorization payload
        const signaturePayloadBytes = Encoder.objectToBytes(signaturePayload);
        const signer = Jws.createSigner(author);
        const jwsBuilder = await GeneralJwsBuilder.create(signaturePayloadBytes, [signer]);
        message.authorization = { signature: jwsBuilder.getJws() };

        const tenant = author.did;
        const didResolver = TestStubGenerator.createDidResolverStub(author);
        const messageStoreStub = sinon.createStubInstance(MessageStoreLevel);
        const dataStoreStub = sinon.createStubInstance(DataStoreLevel);

        const recordsWriteHandler = new RecordsWriteHandler({
          didResolver,
          messageStore          : messageStoreStub,
          dataStore             : dataStoreStub,
          coreModules           : new CoreModuleRegistry(),
          eventLog,
          validationStateReader : createTestValidationStateReader({ messageStore: messageStoreStub, dataStore: dataStoreStub }),
        });
        const reply = await recordsWriteHandler.handle({ tenant, message, dataStream: dataStream! });

        expect(reply.status.code).toBe(400);
        expect(reply.status.detail).toContain('does not match recordId in authorization');
      });

      it('should return 400 if `contextId` in payload of message signature mismatches with `contextId` in the message', async () => {
        // generate a message with module so that computed contextId is also computed and included in message
        const { author, message, recordsWrite, dataStream } = await TestDataGenerator.generateRecordsWrite({ module: 'http://any.value', modulePath: 'any/value' });

        // replace `authorization` with mismatching `contextId`, even though signature is still valid
        const signaturePayload = { ...recordsWrite.signaturePayload };
        signaturePayload.contextId = await TestDataGenerator.randomCborSha256Cid(); // make contextId mismatch in authorization payload
        const signaturePayloadBytes = Encoder.objectToBytes(signaturePayload);
        const signer = Jws.createSigner(author);
        const jwsBuilder = await GeneralJwsBuilder.create(signaturePayloadBytes, [signer]);
        message.authorization = { signature: jwsBuilder.getJws() };

        const tenant = author.did;
        const didResolver = sinon.createStubInstance(UniversalResolver);
        const messageStoreStub = sinon.createStubInstance(MessageStoreLevel);
        const dataStoreStub = sinon.createStubInstance(DataStoreLevel);

        const recordsWriteHandler = new RecordsWriteHandler({
          didResolver,
          messageStore          : messageStoreStub,
          dataStore             : dataStoreStub,
          coreModules           : new CoreModuleRegistry(),
          eventLog,
          validationStateReader : createTestValidationStateReader({ messageStore: messageStoreStub, dataStore: dataStoreStub }),
        });
        const reply = await recordsWriteHandler.handle({ tenant, message, dataStream: dataStream! });

        expect(reply.status.code).toBe(400);
        expect(reply.status.detail).toContain('does not match contextId in authorization');
      });

      it('should return 401 if `authorization` signature check fails', async () => {
        const { author, message, dataStream } = await TestDataGenerator.generateRecordsWrite();
        const tenant = author.did;

        // setting up a stub DID resolver & message store
        // intentionally not supplying the public key so a different public key is generated to simulate invalid signature
        const mismatchingPersona = await TestDataGenerator.generatePersona({ did: author.did, keyId: author.keyId });
        const didResolver = TestStubGenerator.createDidResolverStub(mismatchingPersona);
        const messageStoreStub = sinon.createStubInstance(MessageStoreLevel);
        messageStoreStub.query.resolves({ messages: [] });
        const dataStoreStub = sinon.createStubInstance(DataStoreLevel);

        // stub module validation so the handler reaches authentication/authorization
        sinon.stub(ModuleAuthorization, 'validateReferentialIntegrity').resolves({});

        const recordsWriteHandler = new RecordsWriteHandler({
          didResolver,
          messageStore          : messageStoreStub,
          dataStore             : dataStoreStub,
          coreModules           : new CoreModuleRegistry(),
          eventLog,
          validationStateReader : createTestValidationStateReader({ messageStore: messageStoreStub, dataStore: dataStoreStub }),
        });
        const reply = await recordsWriteHandler.handle({ tenant, message, dataStream: dataStream! });

        expect(reply.status.code).toBe(401);
      });

      it('should return 401 if an unauthorized author is attempting write', async () => {
        const author = await TestDataGenerator.generatePersona();
        const { message, dataStream } = await TestDataGenerator.generateRecordsWrite({ author });

        // setting up a stub DID resolver & message store
        const didResolver = TestStubGenerator.createDidResolverStub(author);
        const messageStoreStub = sinon.createStubInstance(MessageStoreLevel);
        messageStoreStub.query.resolves({ messages: [] });
        const dataStoreStub = sinon.createStubInstance(DataStoreLevel);

        // stub module validation so the handler reaches authentication/authorization
        sinon.stub(ModuleAuthorization, 'validateReferentialIntegrity').resolves({});

        const recordsWriteHandler = new RecordsWriteHandler({
          didResolver,
          messageStore          : messageStoreStub,
          dataStore             : dataStoreStub,
          coreModules           : new CoreModuleRegistry(),
          eventLog,
          validationStateReader : createTestValidationStateReader({ messageStore: messageStoreStub, dataStore: dataStoreStub }),
        });

        const tenant = await (await TestDataGenerator.generatePersona()).did; // unauthorized tenant
        const reply = await recordsWriteHandler.handle({ tenant, message, dataStream: dataStream! });

        expect(reply.status.code).toBe(401);
      });
    });

    describe('concurrent latest-state transitions', () => {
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
        await messageStore.clear();
        await dataStore.clear();
        await resumableTaskStore.clear();
      });

      afterAll(async () => {
        await dwn.close();
      });

      async function configureDefaultModule(author: Persona): Promise<void> {
        const config = await TestDataGenerator.generateModulesConfigure({
          author,
          moduleDefinition: defaultTestModuleDefinition,
        });
        expect((await dwn.processMessage(author.did, config.message)).status.code).toBe(202);
      }

      it('should reject a stale older update with 409 and keep exactly one latest row when a newer update commits first', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        await configureDefaultModule(alice);
        const initialBytes = TestDataGenerator.randomBytes(45_000);
        const initial = await TestDataGenerator.generateRecordsWrite({ author: alice, data: initialBytes });
        const initialReply = await dwn.processMessage(alice.did, initial.message, { dataStream: initial.dataStream });
        expect(initialReply.status.code).toBe(202);

        await Time.minimalSleep();
        const olderUpdateBytes = TestDataGenerator.randomBytes(45_000);
        const olderUpdate = await TestDataGenerator.generateFromRecordsWrite({
          author        : alice,
          existingWrite : initial.recordsWrite,
          data          : olderUpdateBytes,
        });
        const olderUpdateCid = await Message.getCid(olderUpdate.message);

        await Time.minimalSleep();
        const newerUpdateBytes = TestDataGenerator.randomBytes(45_000);
        const newerUpdate = await TestDataGenerator.generateFromRecordsWrite({
          author        : alice,
          existingWrite : initial.recordsWrite,
          data          : newerUpdateBytes,
        });
        const newerUpdateCid = await Message.getCid(newerUpdate.message);

        let releaseOlder!: () => void;
        let olderPaused!: () => void;
        const olderGate = new Promise<void>((resolve) => { releaseOlder = resolve; });
        const olderReachedCommit = new Promise<void>((resolve) => { olderPaused = resolve; });

        const originalCommit = messageStore.commitLatestState.bind(messageStore);
        let pausedOnce = false;
        sinon.stub(messageStore, 'commitLatestState').callsFake(async (tenant, transition, options) => {
          const putCid = await Message.getCid(transition.put.message);
          if (!pausedOnce && putCid === olderUpdateCid) {
            pausedOnce = true;
            olderPaused();
            await olderGate;
          }
          return originalCommit(tenant, transition, options);
        });

        const olderPromise = dwn.processMessage(alice.did, olderUpdate.message, { dataStream: olderUpdate.dataStream });
        await olderReachedCommit;

        const newerReply = await dwn.processMessage(alice.did, newerUpdate.message, { dataStream: newerUpdate.dataStream });
        expect(newerReply.status.code).toBe(202);

        releaseOlder();
        const olderReply = await olderPromise;
        expect(olderReply.status.code).toBe(409);

        const { messages: latestRows } = await messageStore.query(alice.did, [{
          interface         : DwnInterfaceName.Records,
          recordId          : initial.message.recordId,
          isLatestBaseState : true,
        }]);
        expect(latestRows).toHaveLength(1);
        expect(await Message.getCid(latestRows[0])).toBe(newerUpdateCid);

        const read = await RecordsRead.create({
          signer : Jws.createSigner(alice),
          filter : { recordId: initial.message.recordId },
        });
        const readReply = await dwn.processMessage(alice.did, read.message);
        expect(readReply.status.code).toBe(200);
        expect(await DataStream.toBytes(readReply.entry!.data!)).toEqual(newerUpdateBytes);
      });

      it('should retry and commit a newer update when an older update commits while the newer update is in flight', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        await configureDefaultModule(alice);
        const initial = await TestDataGenerator.generateRecordsWrite({
          author : alice,
          data   : TestDataGenerator.randomBytes(45_000),
        });
        expect((await dwn.processMessage(alice.did, initial.message, { dataStream: initial.dataStream })).status.code).toBe(202);

        await Time.minimalSleep();
        const olderUpdate = await TestDataGenerator.generateFromRecordsWrite({
          author        : alice,
          existingWrite : initial.recordsWrite,
          data          : TestDataGenerator.randomBytes(45_000),
        });
        const olderUpdateCid = await Message.getCid(olderUpdate.message);

        await Time.minimalSleep();
        const newerUpdateBytes = TestDataGenerator.randomBytes(45_000);
        const newerUpdate = await TestDataGenerator.generateFromRecordsWrite({
          author        : alice,
          existingWrite : initial.recordsWrite,
          data          : newerUpdateBytes,
        });
        const newerUpdateCid = await Message.getCid(newerUpdate.message);

        let releaseNewer!: () => void;
        let newerPaused!: () => void;
        const newerGate = new Promise<void>((resolve) => { releaseNewer = resolve; });
        const newerReachedCommit = new Promise<void>((resolve) => { newerPaused = resolve; });

        const originalCommit = messageStore.commitLatestState.bind(messageStore);
        let pausedOnce = false;
        sinon.stub(messageStore, 'commitLatestState').callsFake(async (tenant, transition, options) => {
          const putCid = await Message.getCid(transition.put.message);
          if (!pausedOnce && putCid === newerUpdateCid) {
            pausedOnce = true;
            newerPaused();
            await newerGate;
          }
          return originalCommit(tenant, transition, options);
        });

        const newerPromise = dwn.processMessage(alice.did, newerUpdate.message, { dataStream: newerUpdate.dataStream });
        await newerReachedCommit;

        const olderReply = await dwn.processMessage(alice.did, olderUpdate.message, { dataStream: olderUpdate.dataStream });
        expect(olderReply.status.code).toBe(202);

        releaseNewer();
        const newerReply = await newerPromise;
        expect(newerReply.status.code).toBe(202);

        const { messages: latestRows } = await messageStore.query(alice.did, [{
          interface         : DwnInterfaceName.Records,
          recordId          : initial.message.recordId,
          isLatestBaseState : true,
        }]);
        expect(latestRows).toHaveLength(1);
        expect(await Message.getCid(latestRows[0])).toBe(newerUpdateCid);
        expect(await messageStore.get(alice.did, olderUpdateCid)).toBeUndefined();
      });

      it('should converge to one latest tombstone when a RecordsWrite and RecordsDelete race in either order', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        await configureDefaultModule(alice);

        // Case 1: RecordsWrite paused before commit, RecordsDelete commits first -> Write returns 400
        const initial1 = await TestDataGenerator.generateRecordsWrite({ author: alice });
        expect((await dwn.processMessage(alice.did, initial1.message, { dataStream: initial1.dataStream })).status.code).toBe(202);
        await Time.minimalSleep();

        const update1 = await TestDataGenerator.generateFromRecordsWrite({ author: alice, existingWrite: initial1.recordsWrite });
        const update1Cid = await Message.getCid(update1.message);
        const del1 = await TestDataGenerator.generateRecordsDelete({ author: alice, recordId: initial1.message.recordId });
        const del1Cid = await Message.getCid(del1.message);

        let releaseWrite!: () => void;
        let writePaused!: () => void;
        const writeGate = new Promise<void>((resolve) => { releaseWrite = resolve; });
        const writeReachedCommit = new Promise<void>((resolve) => { writePaused = resolve; });

        const originalCommit1 = messageStore.commitLatestState.bind(messageStore);
        let pausedWrite = false;
        const stub1 = sinon.stub(messageStore, 'commitLatestState').callsFake(async (tenant, transition, options) => {
          const putCid = await Message.getCid(transition.put.message);
          if (!pausedWrite && putCid === update1Cid) {
            pausedWrite = true;
            writePaused();
            await writeGate;
          }
          return originalCommit1(tenant, transition, options);
        });

        const writePromise = dwn.processMessage(alice.did, update1.message, { dataStream: update1.dataStream });
        await writeReachedCommit;
        expect((await dwn.processMessage(alice.did, del1.message)).status.code).toBe(202);

        releaseWrite();
        const writeReply = await writePromise;
        expect(writeReply.status.code).toBe(400);
        expect(writeReply.status.detail).toContain(DwnErrorCode.RecordsWriteNotAllowedAfterDelete);
        stub1.restore();

        const { messages: latestAfterCase1 } = await messageStore.query(alice.did, [{
          interface         : DwnInterfaceName.Records,
          recordId          : initial1.message.recordId,
          isLatestBaseState : true,
        }]);
        expect(latestAfterCase1).toHaveLength(1);
        expect(await Message.getCid(latestAfterCase1[0])).toBe(del1Cid);

        // Case 2: RecordsDelete paused before commit, RecordsWrite commits first -> Delete retries and wins
        const initial2 = await TestDataGenerator.generateRecordsWrite({ author: alice });
        expect((await dwn.processMessage(alice.did, initial2.message, { dataStream: initial2.dataStream })).status.code).toBe(202);
        await Time.minimalSleep();

        const update2 = await TestDataGenerator.generateFromRecordsWrite({ author: alice, existingWrite: initial2.recordsWrite });
        const del2 = await TestDataGenerator.generateRecordsDelete({ author: alice, recordId: initial2.message.recordId });
        const del2Cid = await Message.getCid(del2.message);

        let releaseDelete!: () => void;
        let deletePaused!: () => void;
        const deleteGate = new Promise<void>((resolve) => { releaseDelete = resolve; });
        const deleteReachedCommit = new Promise<void>((resolve) => { deletePaused = resolve; });

        const originalCommit2 = messageStore.commitLatestState.bind(messageStore);
        let pausedDelete = false;
        sinon.stub(messageStore, 'commitLatestState').callsFake(async (tenant, transition, options) => {
          const putCid = await Message.getCid(transition.put.message);
          if (!pausedDelete && putCid === del2Cid) {
            pausedDelete = true;
            deletePaused();
            await deleteGate;
          }
          return originalCommit2(tenant, transition, options);
        });

        const deletePromise = dwn.processMessage(alice.did, del2.message);
        await deleteReachedCommit;
        expect((await dwn.processMessage(alice.did, update2.message, { dataStream: update2.dataStream })).status.code).toBe(202);

        releaseDelete();
        expect((await deletePromise).status.code).toBe(202);

        const { messages: latestAfterCase2 } = await messageStore.query(alice.did, [{
          interface         : DwnInterfaceName.Records,
          recordId          : initial2.message.recordId,
          isLatestBaseState : true,
        }]);
        expect(latestAfterCase2).toHaveLength(1);
        expect(await Message.getCid(latestAfterCase2[0])).toBe(del2Cid);
      });

      it('should complete an initial write when ancestry-only and full writes race concurrently', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        await configureDefaultModule(alice);

        const largeBytes = TestDataGenerator.randomBytes(DwnConstant.maxDataSizeAllowedToBeEncoded + 4096);
        const initial = await TestDataGenerator.generateRecordsWrite({
          author : alice,
          data   : largeBytes,
        });
        const initialCid = await Message.getCid(initial.message);

        // Pause the full write right before commitLatestState (after it has already stored its data
        // in dataStore), then let the dataless ancestry-only write of the exact same message commit
        // first (`204`). When the full write resumes and retries, it must complete the record (`202`)
        // instead of treating its own uploaded dataRef as already-completed.
        let releaseFull!: () => void;
        let fullPaused!: () => void;
        const fullGate = new Promise<void>((resolve) => { releaseFull = resolve; });
        const fullReachedCommit = new Promise<void>((resolve) => { fullPaused = resolve; });

        const originalCommit = messageStore.commitLatestState.bind(messageStore);
        let pausedOnce = false;
        sinon.stub(messageStore, 'commitLatestState').callsFake(async (tenant, transition, options) => {
          const putCid = await Message.getCid(transition.put.message);
          if (!pausedOnce && putCid === initialCid && transition.put.indexes.isLatestBaseState === true) {
            pausedOnce = true;
            fullPaused();
            await fullGate;
          }
          return originalCommit(tenant, transition, options);
        });

        const fullPromise = dwn.processMessage(alice.did, initial.message, {
          dataStream: DataStream.fromBytes(largeBytes),
        });
        await fullReachedCommit;

        const ancestryReply = await dwn.processMessage(alice.did, initial.message);
        expect(ancestryReply.status.code).toBe(204);

        releaseFull();
        const fullReply = await fullPromise;
        expect(fullReply.status.code).toBe(202);

        const read = await RecordsRead.create({
          signer : Jws.createSigner(alice),
          filter : { recordId: initial.message.recordId },
        });
        const readReply = await dwn.processMessage(alice.did, read.message);
        expect(readReply.status.code).toBe(200);
        const readBytes = await DataStream.toBytes(readReply.entry!.data!);
        expect(readBytes).toEqual(largeBytes);
      });

      it('should reject a concurrent duplicate full initial write with 409 while keeping data readable', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        await configureDefaultModule(alice);

        const largeBytes = TestDataGenerator.randomBytes(DwnConstant.maxDataSizeAllowedToBeEncoded + 2048);
        const initial = await TestDataGenerator.generateRecordsWrite({
          author : alice,
          data   : largeBytes,
        });
        const initialCid = await Message.getCid(initial.message);

        let releaseSecond!: () => void;
        let secondPaused!: () => void;
        const secondGate = new Promise<void>((resolve) => { releaseSecond = resolve; });
        const secondReachedCommit = new Promise<void>((resolve) => { secondPaused = resolve; });

        const originalCommit = messageStore.commitLatestState.bind(messageStore);
        let pausedOnce = false;
        sinon.stub(messageStore, 'commitLatestState').callsFake(async (tenant, transition, options) => {
          const putCid = await Message.getCid(transition.put.message);
          if (!pausedOnce && putCid === initialCid) {
            pausedOnce = true;
            secondPaused();
            await secondGate;
          }
          return originalCommit(tenant, transition, options);
        });

        const secondPromise = dwn.processMessage(alice.did, initial.message, {
          dataStream: DataStream.fromBytes(largeBytes),
        });
        await secondReachedCommit;

        const firstReply = await dwn.processMessage(alice.did, initial.message, {
          dataStream: DataStream.fromBytes(largeBytes),
        });
        expect(firstReply.status.code).toBe(202);

        releaseSecond();
        const secondReply = await secondPromise;
        expect(secondReply.status.code).toBe(409);

        const read = await RecordsRead.create({
          signer : Jws.createSigner(alice),
          filter : { recordId: initial.message.recordId },
        });
        const readReply = await dwn.processMessage(alice.did, read.message);
        expect(readReply.status.code).toBe(200);
        expect(await DataStream.toBytes(readReply.entry!.data!)).toEqual(largeBytes);
      });

      it('should keep the current record readable when displaced-data cleanup throws after metadata commit', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        await configureDefaultModule(alice);

        const bytesA = TestDataGenerator.randomBytes(DwnConstant.maxDataSizeAllowedToBeEncoded + 1024);
        const bytesB = TestDataGenerator.randomBytes(DwnConstant.maxDataSizeAllowedToBeEncoded + 2048);

        const initial = await TestDataGenerator.generateRecordsWrite({ author: alice, data: bytesA });
        expect((await dwn.processMessage(alice.did, initial.message, { dataStream: DataStream.fromBytes(bytesA) })).status.code).toBe(202);
        await Time.minimalSleep();

        const update = await TestDataGenerator.generateFromRecordsWrite({
          author        : alice,
          existingWrite : initial.recordsWrite,
          data          : bytesB,
        });

        const originalDelete = dataStore.delete.bind(dataStore);
        sinon.stub(dataStore, 'delete').callsFake(async (tenant, recordId, dataCid) => {
          if (dataCid === initial.message.descriptor.dataCid) {
            throw new Error('simulated displaced-data delete failure');
          }
          return originalDelete(tenant, recordId, dataCid);
        });

        const updateReply = await dwn.processMessage(alice.did, update.message, {
          dataStream: DataStream.fromBytes(bytesB),
        });
        expect(updateReply.status.code).toBe(202);

        const read = await RecordsRead.create({
          signer : Jws.createSigner(alice),
          filter : { recordId: initial.message.recordId },
        });
        const readReply = await dwn.processMessage(alice.did, read.message);
        expect(readReply.status.code).toBe(200);
        expect(await DataStream.toBytes(readReply.entry!.data!)).toEqual(bytesB);
      });

      it('should return 409 when a concurrent RecordsDelete is beaten by a stronger tombstone before commit', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        await configureDefaultModule(alice);

        const initial = await TestDataGenerator.generateRecordsWrite({ author: alice });
        expect((await dwn.processMessage(alice.did, initial.message, { dataStream: initial.dataStream })).status.code).toBe(202);
        await Time.minimalSleep();

        const plainDelete = await RecordsDelete.create({
          signer   : Jws.createSigner(alice),
          recordId : initial.message.recordId,
          prune    : false,
        });
        const plainDeleteCid = await Message.getCid(plainDelete.message);

        const pruneDelete = await RecordsDelete.create({
          signer   : Jws.createSigner(alice),
          recordId : initial.message.recordId,
          prune    : true,
        });

        let releasePlain!: () => void;
        let plainPaused!: () => void;
        const plainGate = new Promise<void>((resolve) => { releasePlain = resolve; });
        const plainReachedCommit = new Promise<void>((resolve) => { plainPaused = resolve; });

        const originalCommit = messageStore.commitLatestState.bind(messageStore);
        let pausedOnce = false;
        sinon.stub(messageStore, 'commitLatestState').callsFake(async (tenant, transition, options) => {
          const putCid = await Message.getCid(transition.put.message);
          if (!pausedOnce && putCid === plainDeleteCid) {
            pausedOnce = true;
            plainPaused();
            await plainGate;
          }
          return originalCommit(tenant, transition, options);
        });

        const plainPromise = dwn.processMessage(alice.did, plainDelete.message);
        await plainReachedCommit;

        const pruneReply = await dwn.processMessage(alice.did, pruneDelete.message);
        expect(pruneReply.status.code).toBe(202);

        releasePlain();
        const plainReply = await plainPromise;
        expect(plainReply.status.code).toBe(409);
      });

      it('should preserve current bytes across an A -> B -> A update when B displaced-data cleanup runs late', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        await configureDefaultModule(alice);

        const bytesA = TestDataGenerator.randomBytes(45_000);
        const bytesB = TestDataGenerator.randomBytes(45_000);

        const writeA1 = await TestDataGenerator.generateRecordsWrite({ author: alice, data: bytesA });
        const writeA1Cid = await Message.getCid(writeA1.message);
        expect((await dwn.processMessage(alice.did, writeA1.message, { dataStream: writeA1.dataStream })).status.code).toBe(202);

        await Time.minimalSleep();
        const writeB = await TestDataGenerator.generateFromRecordsWrite({
          author        : alice,
          existingWrite : writeA1.recordsWrite,
          data          : bytesB,
        });

        await Time.minimalSleep();
        const writeA2 = await TestDataGenerator.generateFromRecordsWrite({
          author        : alice,
          existingWrite : writeB.recordsWrite,
          data          : bytesA,
        });

        // Pause B's delayed displaced-data delete for A1 right before dataStore.delete() runs.
        let releaseDelayedDelete!: () => void;
        let delayedDeleteReached!: () => void;
        const deleteGate = new Promise<void>((resolve) => { releaseDelayedDelete = resolve; });
        const deletePaused = new Promise<void>((resolve) => { delayedDeleteReached = resolve; });

        const originalDelete = dataStore.delete.bind(dataStore);
        let pausedOnce = false;
        sinon.stub(dataStore, 'delete').callsFake(async (tenant, recordId, dataCid, options) => {
          if (!pausedOnce && dataCid === writeA1.message.descriptor.dataCid && options?.ownerId === writeA1Cid) {
            pausedOnce = true;
            delayedDeleteReached();
            await deleteGate;
          }
          return originalDelete(tenant, recordId, dataCid, options);
        });

        const writeBPromise = dwn.processMessage(alice.did, writeB.message, { dataStream: writeB.dataStream });
        await deletePaused;

        // Update back to original bytes A while B's cleanup of A1 is still pending.
        const writeA2Reply = await dwn.processMessage(alice.did, writeA2.message, { dataStream: writeA2.dataStream });
        expect(writeA2Reply.status.code).toBe(202);

        // Allow B's delayed cleanup to finish.
        releaseDelayedDelete();
        expect((await writeBPromise).status.code).toBe(202);

        // Reading the newest version (A2) MUST still return 200 with full bytes A (not 410).
        const read = await RecordsRead.create({
          signer : Jws.createSigner(alice),
          filter : { recordId: writeA1.message.recordId },
        });
        const readReply = await dwn.processMessage(alice.did, read.message);
        expect(readReply.status.code).toBe(200);
        expect(await DataStream.toBytes(readReply.entry!.data!)).toEqual(bytesA);
      });

      it('should not delete an active record data reference when a subsequent upload fails CID validation', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        await configureDefaultModule(alice);

        const bytesA = TestDataGenerator.randomBytes(45_000);
        const writeA1 = await TestDataGenerator.generateRecordsWrite({ author: alice, data: bytesA });
        expect((await dwn.processMessage(alice.did, writeA1.message, { dataStream: writeA1.dataStream })).status.code).toBe(202);

        await Time.minimalSleep();
        // Construct an update claiming the same dataCid/dataSize as A, but pass corrupted bytes!
        const writeWithBadBytes = await TestDataGenerator.generateFromRecordsWrite({
          author        : alice,
          existingWrite : writeA1.recordsWrite,
          data          : bytesA,
        });
        const corruptedBytes = new Uint8Array(bytesA);
        corruptedBytes[0] = (corruptedBytes[0] + 1) % 256;

        const badReply = await dwn.processMessage(alice.did, writeWithBadBytes.message, {
          dataStream: DataStream.fromBytes(corruptedBytes),
        });
        expect(badReply.status.code).toBe(400);
        expect(badReply.status.detail).toContain(DwnErrorCode.RecordsWriteDataCidMismatch);

        // Active record A1's bytes MUST remain intact and readable.
        const read = await RecordsRead.create({
          signer : Jws.createSigner(alice),
          filter : { recordId: writeA1.message.recordId },
        });
        const readReply = await dwn.processMessage(alice.did, read.message);
        expect(readReply.status.code).toBe(200);
        expect(await DataStream.toBytes(readReply.entry!.data!)).toEqual(bytesA);
      });

      it('should transfer owner ref on dataless update and garbage-collect prior data after replacement', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        await configureDefaultModule(alice);

        const bytesA = TestDataGenerator.randomBytes(45_000);
        const bytesB = TestDataGenerator.randomBytes(45_000);

        const writeA1 = await TestDataGenerator.generateRecordsWrite({ author: alice, data: bytesA });
        expect((await dwn.processMessage(alice.did, writeA1.message, { dataStream: writeA1.dataStream })).status.code).toBe(202);

        await Time.minimalSleep();
        // Metadata-only update (no dataStream) reusing bytesA's dataCid & dataSize.
        const writeA2 = await RecordsWrite.createFrom({
          recordsWriteMessage : writeA1.message,
          published           : true,
          signer              : Jws.createSigner(alice),
        });
        expect((await dwn.processMessage(alice.did, writeA2.message)).status.code).toBe(202);

        const readAfterMetaUpdate = await RecordsRead.create({
          signer : Jws.createSigner(alice),
          filter : { recordId: writeA1.message.recordId },
        });
        const metaReadReply = await dwn.processMessage(alice.did, readAfterMetaUpdate.message);
        expect(metaReadReply.status.code).toBe(200);
        expect(await DataStream.toBytes(metaReadReply.entry!.data!)).toEqual(bytesA);

        await Time.minimalSleep();
        // Replace with bytesB -> A's refs (both A1 and A2) must be fully released.
        const writeB = await TestDataGenerator.generateFromRecordsWrite({
          author        : alice,
          existingWrite : writeA2,
          data          : bytesB,
        });
        expect((await dwn.processMessage(alice.did, writeB.message, { dataStream: writeB.dataStream })).status.code).toBe(202);

        expect(await dataStore.get(alice.did, writeA1.message.recordId, writeA1.message.descriptor.dataCid)).toBeUndefined();
        const finalRead = await RecordsRead.create({
          signer : Jws.createSigner(alice),
          filter : { recordId: writeA1.message.recordId },
        });
        const finalReply = await dwn.processMessage(alice.did, finalRead.message);
        expect(finalReply.status.code).toBe(200);
        expect(await DataStream.toBytes(finalReply.entry!.data!)).toEqual(bytesB);
      });
    });

    describe('attestation validation tests', () => {
      it('should fail with 400 if `attestation` payload contains properties other than `descriptorCid`', async () => {
        const { author, message, recordsWrite, dataStream } = await TestDataGenerator.generateRecordsWrite();
        const tenant = author.did;
        const signer = Jws.createSigner(author);

        // replace `attestation` with one that has an additional property, but go the extra mile of making sure signature is valid
        const descriptorCid = recordsWrite.signaturePayload!.descriptorCid;
        const attestationPayload = { descriptorCid, someAdditionalProperty: 'anyValue' }; // additional property is not allowed
        const attestationPayloadBytes = Encoder.objectToBytes(attestationPayload);
        const attestationBuilder = await GeneralJwsBuilder.create(attestationPayloadBytes, [signer]);
        message.attestation = attestationBuilder.getJws();

        // recreate the `authorization` based on the new` attestationCid`
        const signaturePayload = { ...recordsWrite.signaturePayload };
        signaturePayload.attestationCid = await Cid.computeCid(attestationPayload);
        const signaturePayloadBytes = Encoder.objectToBytes(signaturePayload);
        const authorizationBuilder = await GeneralJwsBuilder.create(signaturePayloadBytes, [signer]);
        message.authorization = { signature: authorizationBuilder.getJws() };

        const didResolver = TestStubGenerator.createDidResolverStub(author);
        const messageStoreStub = sinon.createStubInstance(MessageStoreLevel);
        const dataStoreStub = sinon.createStubInstance(DataStoreLevel);

        const recordsWriteHandler = new RecordsWriteHandler({
          didResolver,
          messageStore          : messageStoreStub,
          dataStore             : dataStoreStub,
          coreModules           : new CoreModuleRegistry(),
          eventLog,
          validationStateReader : createTestValidationStateReader({ messageStore: messageStoreStub, dataStore: dataStoreStub }),
        });
        const reply = await recordsWriteHandler.handle({ tenant, message, dataStream: dataStream! });

        expect(reply.status.code).toBe(400);
        expect(reply.status.detail).toContain(`Only 'descriptorCid' is allowed in attestation payload`);
      });

      it('should fail validation with 400 if more than 1 attester is given ', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        const bob = await TestDataGenerator.generateDidKeyPersona();
        const { message, dataStream } = await TestDataGenerator.generateRecordsWrite({ author: alice, attesters: [alice, bob] });

        const recordsWriteHandler = new RecordsWriteHandler({
          didResolver, messageStore, dataStore, coreModules           : new CoreModuleRegistry(), eventLog,
          validationStateReader : createTestValidationStateReader({ messageStore, dataStore }),
        });
        const writeReply = await recordsWriteHandler.handle({ tenant: alice.did, message, dataStream: dataStream! });

        expect(writeReply.status.code).toBe(400);
        expect(writeReply.status.detail).toContain('implementation only supports 1 attester');
      });

      it('should fail validation with 400 if the `attestation` does not include the correct `descriptorCid`', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        const { message, dataStream } = await TestDataGenerator.generateRecordsWrite({ author: alice, attesters: [alice] });

        // create another write and use its `attestation` value instead, that `attestation` will point to an entirely different `descriptorCid`
        const anotherWrite = await TestDataGenerator.generateRecordsWrite({ attesters: [alice] });
        message.attestation = anotherWrite.message.attestation;

        const recordsWriteHandler = new RecordsWriteHandler({
          didResolver, messageStore, dataStore, coreModules           : new CoreModuleRegistry(), eventLog,
          validationStateReader : createTestValidationStateReader({ messageStore, dataStore }),
        });
        const writeReply = await recordsWriteHandler.handle({ tenant: alice.did, message, dataStream: dataStream! });

        expect(writeReply.status.code).toBe(400);
        expect(writeReply.status.detail).toContain('does not match expected descriptorCid');
      });

      it('should fail validation with 400 if expected CID of `attestation` mismatches the `attestationCid` in `authorization`', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        const { message, dataStream } = await TestDataGenerator.generateRecordsWrite({ author: alice, attesters: [alice] });

        // replace valid attestation (the one signed by `authorization` with another attestation to the same message (descriptorCid)
        const bob = await TestDataGenerator.generateDidKeyPersona();
        const descriptorCid = await Cid.computeCid(message.descriptor);
        const attestationNotReferencedByAuthorization = await RecordsWrite['createAttestation'](descriptorCid, Jws.createSigners([bob]));
        message.attestation = attestationNotReferencedByAuthorization;

        const recordsWriteHandler = new RecordsWriteHandler({
          didResolver, messageStore, dataStore, coreModules           : new CoreModuleRegistry(), eventLog,
          validationStateReader : createTestValidationStateReader({ messageStore, dataStore }),
        });
        const writeReply = await recordsWriteHandler.handle({ tenant: alice.did, message, dataStream: dataStream! });

        expect(writeReply.status.code).toBe(400);
        expect(writeReply.status.detail).toContain('does not match attestationCid');
      });
    });

    describe('unknown error', () => {
      it('should throw if `recordsWriteHandler.processMessageWithoutDataStream()` throws unknown error', async () => {
        // simulate an initial write to test non-data path, as initial writes without data are always accepted (bot not readable)
        // https://github.com/enboxorg/enbox/issues/628
        const { author, message: initialWriteMessage, recordsWrite: initialWrite } = await TestDataGenerator.generateRecordsWrite();
        await Time.minimalSleep();

        const { message, dataStream } = await TestDataGenerator.generateFromRecordsWrite({ author, existingWrite: initialWrite });
        const tenant = author.did;
        const didResolverStub = TestStubGenerator.createDidResolverStub(author);
        const messageStoreStub = sinon.createStubInstance(MessageStoreLevel);
        messageStoreStub.query.resolves({ messages: [ initialWriteMessage ] });

        const dataStoreStub = sinon.createStubInstance(DataStoreLevel);

        // stub module validation so the handler reaches the process methods
        sinon.stub(ModuleAuthorization, 'validateReferentialIntegrity').resolves({});

        const recordsWriteHandler = new RecordsWriteHandler({
          didResolver           : didResolverStub, messageStore          : messageStoreStub,
          dataStore             : dataStoreStub, coreModules           : new CoreModuleRegistry(), eventLog,
          validationStateReader : createTestValidationStateReader({ messageStore: messageStoreStub, dataStore: dataStoreStub }),
        });

        // stub the squash backstop so the stubbed messageStore (which returns RecordsWrite messages
        // for all queries) does not interfere with the flow reaching the process methods
        sinon.stub(recordsWriteHandler as any, 'enforceSquashBackstop').resolves();

        // simulate throwing unexpected error
        sinon.stub(recordsWriteHandler as any, 'processMessageWithoutDataStream').throws(new Error('an unknown error in recordsWriteHandler.processMessageWithoutDataStream()'));
        sinon.stub(recordsWriteHandler as any, 'processMessageWithDataStream').throws(new Error('an unknown error in recordsWriteHandler.processMessageWithDataStream()'));

        let handlerPromise = recordsWriteHandler.handle({ tenant, message, dataStream: dataStream! }); // with data stream
        await expect(handlerPromise).rejects.toThrow(
          'an unknown error in recordsWriteHandler.processMessageWithDataStream()');

        handlerPromise = recordsWriteHandler.handle({ tenant, message }); // without data stream
        await expect(handlerPromise).rejects.toThrow(
          'an unknown error in recordsWriteHandler.processMessageWithoutDataStream()');
      });

    });
  });
}
