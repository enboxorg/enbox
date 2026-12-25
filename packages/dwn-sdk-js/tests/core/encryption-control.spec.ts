import type { Persona } from '../utils/test-data-generator.js';
import type { ValidationStateReader } from '../../src/types/validation-state-reader.js';
import type { MessageStore, ModuleDefinition, ModuleRuleSet, RecordsReadMessage, RecordsWriteMessage } from '../../src/index.js';

import sinon from 'sinon';

import { afterEach, describe, expect, it } from 'bun:test';

import { EncryptionControl } from '../../src/core/encryption-control.js';
import { EncryptionControlDeliveryRecipientAuthority } from '../../src/types/encryption-types.js';
import { Jws } from '../../src/utils/jws.js';
import { ModulesConfigure } from '../../src/interfaces/modules-configure.js';
import { PermissionGrant } from '../../src/modules/permission-grant.js';
import { RecordsQuery } from '../../src/interfaces/records-query.js';
import { TestDataGenerator } from '../utils/test-data-generator.js';
import { createAudienceControlWrite, createDeliveryControlWrite } from '../utils/encryption-control-test-utils.js';
import { DwnInterfaceName, DwnMethodName, Modules } from '../../src/index.js';
import { ENCRYPTION_CONTROL_AUDIENCE_PATH, ENCRYPTION_CONTROL_DELIVERY_PATH } from '../../src/core/constants.js';

const tenant = 'did:example:tenant';

describe('EncryptionControl', () => {
  afterEach(() => {
    sinon.restore();
  });

  describe('canRead()', () => {
    it('returns true for non-control records', async () => {
      const result = await EncryptionControl.canRead({
        tenant,
        incomingMessage       : makeIncomingMessage(),
        requester             : 'did:example:alice',
        recordsWriteMessage   : makeRecordsWriteMessage({ modulePath: 'thread/message' }),
        validationStateReader : {} as ValidationStateReader,
      });

      expect(result).toBe(true);
    });

    it('returns true when the requester is the tenant', async () => {
      const result = await EncryptionControl.canRead({
        tenant,
        incomingMessage       : makeIncomingMessage(),
        requester             : tenant,
        recordsWriteMessage   : makeRecordsWriteMessage({ modulePath: ENCRYPTION_CONTROL_AUDIENCE_PATH }),
        validationStateReader : {} as ValidationStateReader,
      });

      expect(result).toBe(true);
    });
  });

  describe('filterVisibleControlRecords()', () => {
    it('returns an empty array immediately when given no records', async () => {
      const validationStateReader = {
        fetchGrant: (): never => {
          throw new Error('should not read state for empty page');
        },
      } as unknown as ValidationStateReader;

      const result = await EncryptionControl.filterVisibleControlRecords({
        tenant,
        incomingMessage      : makeIncomingMessage() as any,
        requester            : 'did:example:bob',
        recordsWriteMessages : [],
        validationStateReader,
      });

      expect(result).toEqual([]);
    });

    it('reuses invoked-role decoding and module-graph loading across distinct audience tuples on a page', async () => {
      const moduleUri = 'http://encryption-control-filter-cache-audience.xyz';
      const { alice, bob, encryptedDefinition } = await setupEncryptedControlFixture(moduleUri, {
        types: {
          admin  : { schema: 'http://admin-schema', dataFormats: ['application/json'] },
          member : { schema: 'http://member-schema', dataFormats: ['application/json'] },
          reader : { schema: 'http://reader-schema', dataFormats: ['application/json'] },
          note   : { schema: 'http://note-schema', dataFormats: ['text/plain'], encryptionRequired: true },
        },
        structure: {
          admin  : { $role: true },
          member : { $role: true, $actions: [{ role: 'admin', can: ['create'] }] },
          reader : { $role: true, $actions: [{ role: 'admin', can: ['create'] }] },
          note   : { $actions: [{ role: 'member', can: ['read'] }, { role: 'reader', can: ['read'] }] },
        },
      });

      const memberAudience = await createAudienceControlWrite({
        author      : alice,
        module      : moduleUri,
        rolePath    : 'member',
        roleRuleSet : encryptedDefinition.structure.member as ModuleRuleSet,
      });
      const readerAudience = await createAudienceControlWrite({
        author      : alice,
        module      : moduleUri,
        rolePath    : 'reader',
        roleRuleSet : encryptedDefinition.structure.reader as ModuleRuleSet,
      });

      // The grant covers the control query. The admin role governs the individual audience tuples.
      const filter = { module: moduleUri, modulePath: ENCRYPTION_CONTROL_AUDIENCE_PATH };
      const tenantGrant = await TestDataGenerator.generateGrantCreate({
        author    : alice,
        grantedTo : bob,
        scope     : { interface: DwnInterfaceName.Records, method: DwnMethodName.Read, ...filter },
      });
      const query = await RecordsQuery.create({
        filter,
        moduleRole        : 'admin',
        permissionGrantId : tenantGrant.message.recordId,
        signer            : Jws.createSigner(bob),
      });
      const tenantQuery = await RecordsQuery.create({ filter, signer: Jws.createSigner(alice) });

      const { counts, reader } = createCountingValidationReader(
        encryptedDefinition,
        PermissionGrant.parse(tenantGrant.dataEncodedMessage),
        (input): boolean => input.modulePath === 'admin' && input.recipient === bob.did,
      );
      const decodePayloadSpy = sinon.spy(Jws, 'decodePlainObjectPayload');

      const visible = await EncryptionControl.filterVisibleControlRecords({
        tenant                : alice.did,
        incomingMessage       : query.message,
        requester             : bob.did,
        recordsWriteMessages  : [memberAudience.recordsWrite.message, readerAudience.recordsWrite.message],
        validationStateReader : reader,
      });

      expect(visible.map(record => record.recordId)).toEqual([
        memberAudience.recordsWrite.message.recordId,
        readerAudience.recordsWrite.message.recordId,
      ]);
      expect(counts.fetchModuleDefinition).toBe(1);
      expect(decodePayloadSpy.callCount).toBe(1);
      expect(counts.hasMatchingRoleRecord).toBe(2);

      // Tenant fast path performs zero state reads or payload decodes.
      decodePayloadSpy.resetHistory();
      const tenantVisible = await EncryptionControl.filterVisibleControlRecords({
        tenant                : alice.did,
        incomingMessage       : tenantQuery.message,
        requester             : alice.did,
        recordsWriteMessages  : [memberAudience.recordsWrite.message, readerAudience.recordsWrite.message],
        validationStateReader : reader,
      });
      expect(tenantVisible).toHaveLength(2);
      expect(counts.hasMatchingRoleRecord).toBe(2);
      expect(counts.fetchModuleDefinition).toBe(1);
      expect(decodePayloadSpy.callCount).toBe(0);
    });

    it('reuses grant, revocation, and module-definition lookups across delivery records on a page', async () => {
      const delegate = await TestDataGenerator.generateDidKeyPersona();
      const moduleUri = 'http://encryption-control-filter-cache-delivery.xyz';
      const { alice, bob, encryptedDefinition } = await setupEncryptedControlFixture(moduleUri, {
        types: {
          member : { schema: 'http://member-schema', dataFormats: ['application/json'] },
          note   : { schema: 'http://note-schema', dataFormats: ['text/plain'], encryptionRequired: true },
        },
        structure: {
          member : { $role: true },
          note   : { $actions: [{ role: 'member', can: ['read'] }] },
        },
      });
      const roleRuleSet = encryptedDefinition.structure.member as ModuleRuleSet;

      const tenantGrant = await TestDataGenerator.generateGrantCreate({
        author    : alice,
        grantedTo : bob,
        scope     : { interface: DwnInterfaceName.Records, method: DwnMethodName.Read, module: moduleUri },
      });
      const delegatedGrant = await TestDataGenerator.generateGrantCreate({
        author    : bob,
        grantedTo : delegate,
        delegated : true,
        scope     : { interface: DwnInterfaceName.Records, method: DwnMethodName.Read, module: moduleUri, modulePath: 'note' },
      });
      const query = await RecordsQuery.create({
        delegatedGrant    : delegatedGrant.dataEncodedMessage,
        filter            : { module: moduleUri, modulePath: ENCRYPTION_CONTROL_DELIVERY_PATH },
        permissionGrantId : tenantGrant.message.recordId,
        signer            : Jws.createSigner(delegate),
      });

      const audience = await createAudienceControlWrite({ author: alice, module: moduleUri, rolePath: 'member', roleRuleSet });
      const deliveryInput = {
        author             : alice,
        keyId              : audience.keyId,
        module             : moduleUri,
        recipient          : bob.did,
        recipientAuthority : EncryptionControlDeliveryRecipientAuthority.RoleHolder,
        rolePath           : 'member',
        roleRuleSet,
      };
      const delivery1 = await createDeliveryControlWrite(deliveryInput);
      const delivery2 = await createDeliveryControlWrite(deliveryInput);

      const { counts, reader } = createCountingValidationReader(
        encryptedDefinition,
        PermissionGrant.parse(tenantGrant.dataEncodedMessage),
      );

      const visible = await EncryptionControl.filterVisibleControlRecords({
        tenant                : alice.did,
        incomingMessage       : query.message,
        requester             : delegate.did,
        recordsWriteMessages  : [delivery1.recordsWrite.message, delivery2.recordsWrite.message],
        validationStateReader : reader,
      });

      expect(visible.map(record => record.recordId)).toEqual([
        delivery1.recordsWrite.message.recordId,
        delivery2.recordsWrite.message.recordId,
      ]);
      expect(counts.fetchGrant).toBe(1);
      expect(counts.fetchOldestGrantRevocation).toBe(2);
      expect(counts.fetchModuleDefinition).toBe(1);
    });
  });

  describe('projectCurrentAudienceRecords()', () => {
    it('should reuse current audience resolution results from a caller-provided cache', async () => {
      const current = makeAudienceRecordsWriteMessage({
        dateCreated : '2026-01-01T00:00:00.000000Z',
        keyId       : 'current',
        recordId    : 'current-record',
      });
      const loser = makeAudienceRecordsWriteMessage({
        dateCreated : '2026-01-01T00:00:01.000000Z',
        keyId       : 'loser',
        recordId    : 'loser-record',
      });
      let queryCount = 0;
      const messageStore = {
        query: async (): Promise<{ messages: RecordsWriteMessage[] }> => {
          queryCount++;
          return { messages: [current, loser] };
        },
      } as unknown as MessageStore;
      const currentAudienceRecordIdCache = new Map<string, string | undefined>();

      const loserProjection = await EncryptionControl.projectCurrentAudienceRecords({
        currentAudienceRecordIdCache,
        messageStore,
        tenant,
        recordsWriteMessages: [loser],
      });
      expect(loserProjection).toEqual([]);

      const currentProjection = await EncryptionControl.projectCurrentAudienceRecords({
        currentAudienceRecordIdCache,
        messageStore,
        tenant,
        recordsWriteMessages: [current],
      });
      expect(currentProjection.map(record => record.recordId)).toEqual(['current-record']);
      expect(queryCount).toBe(1);
    });
  });
});

async function setupEncryptedControlFixture(
  moduleUri: string,
  shape: Pick<ModuleDefinition, 'types' | 'structure'>,
): Promise<{ alice: Persona; bob: Persona; encryptedDefinition: ModuleDefinition }> {
  const alice = await TestDataGenerator.generateDidKeyPersona();
  const bob = await TestDataGenerator.generateDidKeyPersona();
  const encryptedDefinition = await Modules.deriveAndInjectPublicEncryptionKeys(
    { module: moduleUri, published: false, ...shape },
    TestDataGenerator.createModulePathKeyDeriver(alice.keyId, alice.encryptionKeyPair.privateJwk),
  );
  expect(() => ModulesConfigure.validateModuleDefinition(encryptedDefinition)).not.toThrow();
  return { alice, bob, encryptedDefinition };
}

function createCountingValidationReader(
  definition: ModuleDefinition,
  grant: PermissionGrant,
  matchRole?: (input: { modulePath: string; recipient: string }) => boolean,
): {
  counts: {
    fetchGrant: number;
    fetchOldestGrantRevocation: number;
    fetchModuleDefinition: number;
    hasMatchingRoleRecord: number;
  };
  reader: ValidationStateReader;
} {
  const counts = {
    fetchGrant                 : 0,
    fetchOldestGrantRevocation : 0,
    fetchModuleDefinition      : 0,
    hasMatchingRoleRecord      : 0,
  };
  const reader = {
    fetchGrant: async (): Promise<PermissionGrant> => {
      counts.fetchGrant++;
      return grant;
    },
    fetchOldestGrantRevocation: async (): Promise<undefined> => {
      counts.fetchOldestGrantRevocation++;
      return undefined;
    },
    fetchModuleDefinition: async (): Promise<ModuleDefinition> => {
      counts.fetchModuleDefinition++;
      return definition;
    },
    hasMatchingRoleRecord: async (input: { modulePath: string; recipient: string }): Promise<boolean> => {
      counts.hasMatchingRoleRecord++;
      return matchRole?.(input) ?? false;
    },
  } as unknown as ValidationStateReader;

  return { counts, reader };
}

function makeIncomingMessage(): RecordsReadMessage {
  return {
    descriptor: {
      interface : DwnInterfaceName.Records,
      method    : DwnMethodName.Read,
    },
  } as RecordsReadMessage;
}

function makeRecordsWriteMessage(options: { modulePath: string }): RecordsWriteMessage {
  return {
    descriptor: {
      modulePath: options.modulePath,
    },
  } as RecordsWriteMessage;
}

function makeAudienceRecordsWriteMessage(options: {
  dateCreated: string;
  keyId: string;
  recordId: string;
}): RecordsWriteMessage {
  return {
    descriptor: {
      interface   : DwnInterfaceName.Records,
      method      : DwnMethodName.Write,
      module      : 'http://example.com/module',
      modulePath  : ENCRYPTION_CONTROL_AUDIENCE_PATH,
      dateCreated : options.dateCreated,
      tags        : {
        contextId : '',
        keyId     : options.keyId,
        module    : 'http://example.com/module',
        rolePath  : 'member',
      },
    },
    recordId: options.recordId,
  } as unknown as RecordsWriteMessage;
}
