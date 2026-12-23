import type { DidResolver } from '@enbox/dids';
import type { Persona } from '../utils/test-data-generator.js';
import type {
  DataStore,
  MessageStore,
  ModuleDefinition,
  PrivateKeyJwk,
  PublicAudienceBundle,
  PublicKeyJwk,
  RecordsDeleteMessage,
  RecordsWriteMessage,
  ResumableTaskStore,
  SourceRoleAudienceKeyEncryptionInput,
  X25519KeyEncryptionInput,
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
import { getRuleSetAtPath } from '../../src/utils/modules.js';
import { Jws } from '../../src/utils/jws.js';
import { KeyDerivationScheme } from '../../src/utils/hd-key.js';
import { Poller } from '../utils/poller.js';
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
import { X25519 } from '@enbox/crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import {
  ContentEncryptionAlgorithm,
  Encryption,
  KeyAgreementAlgorithm,
  PUBLIC_AUDIENCE_DERIVATION_SCHEME,
  PUBLIC_AUDIENCE_SEAL_DERIVATION_SCHEME,
  ROLE_AUDIENCE_DERIVATION_SCHEME,
} from '../../src/utils/encryption.js';
import {
  createAudienceControlWrite,
  installEncryptedModule,
  processControlWrite,
} from '../utils/encryption-control-test-utils.js';
import { DidKey, UniversalResolver } from '@enbox/dids';
import { DwnInterfaceName, DwnMethodName } from '../../src/index.js';

const MODULE_URI = 'https://example.com/modules/public-audience-serving-notebook';

function notebookDefinition(): ModuleDefinition {
  return {
    module    : MODULE_URI,
    published : true,
    types     : {
      notebook    : { dataFormats: ['application/json'], encryptionRequired: true },
      admin       : { dataFormats: ['application/json'] },
      editor      : { dataFormats: ['application/json'] },
      page        : { dataFormats: ['application/json'], encryptionRequired: true },
      delta       : { dataFormats: ['application/octet-stream'], encryptionRequired: true },
      attachment  : { dataFormats: ['application/octet-stream'], encryptionRequired: true },
      note        : { schema: 'https://example.com/schemas/public-note', dataFormats: ['text/plain'], encryptionRequired: true },
      capped      : { dataFormats: ['text/plain'], encryptionRequired: true },
      privateNote : { dataFormats: ['text/plain'], encryptionRequired: true },
    },
    structure: {
      notebook: {
        $actions: [
          { role: 'notebook/admin', can: ['read'] },
          { role: 'notebook/editor', can: ['read'] },
        ],
        admin  : { $role: true },
        editor : { $role: true },
        page   : {
          $publishable    : true,
          $publicAudience : ['delta', 'attachment', 'note', 'capped'],
          $actions        : [
            { role: 'notebook/admin', can: ['read'] },
            { role: 'notebook/editor', can: ['read'] },
          ],
          delta: {
            $immutable : true,
            $squash    : true,
            $actions   : [
              { role: 'notebook/admin', can: ['create', 'read', 'squash', 'co-delete'] },
              { role: 'notebook/editor', can: ['create', 'read'] },
            ],
          },
          attachment: {
            $immutable : true,
            $actions   : [
              { role: 'notebook/admin', can: ['create', 'read', 'co-delete'] },
              { role: 'notebook/editor', can: ['create', 'read'] },
            ],
          },
          note: {
            $actions: [
              { role: 'notebook/editor', can: ['create', 'read', 'co-update'] },
            ],
          },
          capped: {
            $recordLimit: { max: 1 },
          },
          privateNote: {
            $actions: [{ role: 'notebook/editor', can: ['create', 'read'] }],
          },
        },
      },
    },
  };
}

type RoleAudienceInfo = {
  keyId: string;
  publicKey: PublicKeyJwk;
  rolePath: string;
};

type NotebookContext = {
  attachmentPublicKey: PublicKeyJwk;
  cappedPublicKey: PublicKeyJwk;
  definition: ModuleDefinition;
  deltaPublicKey: PublicKeyJwk;
  notebookId: string;
  notePublicKey: PublicKeyJwk;
  pageKeyId: string;
  pagePublicKey: PublicKeyJwk;
  privateNotePublicKey: PublicKeyJwk;
  roleAudiences: RoleAudienceInfo[];
};

type PageFixture = {
  audienceKeyId: string;
  audiencePrivateKey: PrivateKeyJwk;
  audiencePrivateKeyBytes: Uint8Array;
  audiencePublicKey: PublicKeyJwk;
  bundle: PublicAudienceBundle;
  cek: Uint8Array;
  ciphertext: Uint8Array;
  contextId: string;
  iv: Uint8Array;
  latestWrite: RecordsWrite;
  recordId: string;
};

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
        didResolver,
        messageStore,
        dataStore,
        eventLog,
        resumableTaskStore,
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

    function roleAudienceKeyInputs(roleAudiences: RoleAudienceInfo[]): SourceRoleAudienceKeyEncryptionInput[] {
      return roleAudiences.map((ra): SourceRoleAudienceKeyEncryptionInput => ({
        algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
        derivationScheme : ROLE_AUDIENCE_DERIVATION_SCHEME,
        keyId            : ra.keyId,
        module           : MODULE_URI,
        publicKey        : ra.publicKey,
        rolePath         : ra.rolePath,
      }));
    }

    async function setupNotebook(
      alice: Persona,
      roles?: { admin?: Persona; editor?: Persona },
      targetDwn: Dwn = dwn,
    ): Promise<NotebookContext> {
      const definition = await installEncryptedModule(targetDwn, alice, notebookDefinition());
      const notebookPublicKey = getRuleSetAtPath('notebook', definition.structure)!.$keyAgreement!.publicKeyJwk;
      const pagePublicKey = getRuleSetAtPath('notebook/page', definition.structure)!.$keyAgreement!.publicKeyJwk;
      const deltaPublicKey = getRuleSetAtPath('notebook/page/delta', definition.structure)!.$keyAgreement!.publicKeyJwk;
      const attachmentPublicKey = getRuleSetAtPath('notebook/page/attachment', definition.structure)!.$keyAgreement!.publicKeyJwk;
      const notePublicKey = getRuleSetAtPath('notebook/page/note', definition.structure)!.$keyAgreement!.publicKeyJwk;
      const cappedPublicKey = getRuleSetAtPath('notebook/page/capped', definition.structure)!.$keyAgreement!.publicKeyJwk;
      const privateNotePublicKey = getRuleSetAtPath('notebook/page/privateNote', definition.structure)!.$keyAgreement!.publicKeyJwk;

      const nbPlaintext = Encoder.objectToBytes({ title: 'Serving Notebook' });
      const nbCek = TestDataGenerator.randomBytes(32);
      const nbIv = TestDataGenerator.randomBytes(16);
      const nbCiphertext = await Encryption.encrypt(ContentEncryptionAlgorithm.A256CTR, nbCek, nbIv, nbPlaintext);
      const nbDescriptor = await RecordsWrite.createDescriptor({
        data       : nbCiphertext,
        dataFormat : 'application/json',
        module     : MODULE_URI,
        modulePath : 'notebook',
      });
      const notebookId = await RecordsWrite.getEntryId(alice.did, nbDescriptor);

      const roleAudiences: RoleAudienceInfo[] = [];
      for (const rolePath of ['notebook/admin', 'notebook/editor']) {
        const audienceWrite = await createAudienceControlWrite({
          author      : alice,
          contextId   : notebookId,
          module      : MODULE_URI,
          rolePath,
          roleRuleSet : getRuleSetAtPath(rolePath, definition.structure)!,
        });
        await processControlWrite(targetDwn, alice.did, audienceWrite);
        roleAudiences.push({
          keyId     : audienceWrite.keyId,
          publicKey : alice.encryptionKeyPair.publicJwk,
          rolePath,
        });
      }

      const notebookWrite = await RecordsWrite.create({
        data             : nbCiphertext,
        dataFormat       : 'application/json',
        dateCreated      : nbDescriptor.dateCreated,
        messageTimestamp : nbDescriptor.messageTimestamp,
        module           : MODULE_URI,
        modulePath       : 'notebook',
        signer           : Jws.createSigner(alice),
        encryptionInput  : {
          initializationVector : nbIv,
          key                  : nbCek,
          keyEncryptionInputs  : [
            {
              algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
              derivationScheme : KeyDerivationScheme.ModulePath,
              keyId            : await Encryption.getKeyId(notebookPublicKey),
              publicKey        : notebookPublicKey,
            },
            ...roleAudienceKeyInputs(roleAudiences),
          ],
        },
      });
      expect((await targetDwn.processMessage(alice.did, notebookWrite.message, {
        dataStream: DataStream.fromBytes(nbCiphertext),
      })).status.code).toBe(202);

      const assignments: [string, Persona | undefined][] = [
        ['notebook/admin', roles?.admin],
        ['notebook/editor', roles?.editor],
      ];
      for (const [rolePath, recipient] of assignments) {
        if (recipient === undefined) {
          continue;
        }
        const roleData = Encoder.objectToBytes({ role: rolePath });
        const roleWrite = await RecordsWrite.create({
          data            : roleData,
          dataFormat      : 'application/json',
          module          : MODULE_URI,
          modulePath      : rolePath,
          parentContextId : notebookId,
          recipient       : recipient.did,
          signer          : Jws.createSigner(alice),
        });
        expect((await targetDwn.processMessage(alice.did, roleWrite.message, {
          dataStream: DataStream.fromBytes(roleData),
        })).status.code).toBe(202);
      }

      return {
        attachmentPublicKey,
        cappedPublicKey,
        definition,
        deltaPublicKey,
        notebookId,
        notePublicKey,
        pageKeyId: await Encryption.getKeyId(pagePublicKey),
        pagePublicKey,
        privateNotePublicKey,
        roleAudiences,
      };
    }

    async function createPage(
      alice: Persona,
      ctx: NotebookContext,
      title: string,
      options?: { commit?: boolean; targetDwn?: Dwn },
    ): Promise<PageFixture> {
      const targetDwn = options?.targetDwn ?? dwn;
      const plaintext = Encoder.objectToBytes({ title });
      const cek = TestDataGenerator.randomBytes(32);
      const iv = TestDataGenerator.randomBytes(16);
      const ciphertext = await Encryption.encrypt(ContentEncryptionAlgorithm.A256CTR, cek, iv, plaintext);
      const descriptor = await RecordsWrite.createDescriptor({
        data            : ciphertext,
        dataFormat      : 'application/json',
        module          : MODULE_URI,
        modulePath      : 'notebook/page',
        parentContextId : ctx.notebookId,
      });
      const recordId = await RecordsWrite.getEntryId(alice.did, descriptor);
      const contextId = `${ctx.notebookId}/${recordId}`;

      const audiencePrivateKey = await X25519.generateKey() as PrivateKeyJwk;
      const audiencePublicKey = await X25519.getPublicKey({ key: audiencePrivateKey }) as PublicKeyJwk;
      const audiencePrivateKeyBytes = await X25519.privateKeyToBytes({ privateKey: audiencePrivateKey });
      const audienceKeyId = await Encryption.getKeyId(audiencePublicKey);
      const sealedPrivateKey = await Encryption.wrapPublicAudienceSeal({
        privateKeyBytes : audiencePrivateKeyBytes,
        keyInput        : {
          algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
          audienceKeyId,
          derivationScheme : PUBLIC_AUDIENCE_SEAL_DERIVATION_SCHEME,
          keyId            : ctx.pageKeyId,
          module           : MODULE_URI,
          publicKey        : ctx.pagePublicKey,
          rootContextId    : contextId,
          rootPath         : 'notebook/page',
        },
      });
      const bundle: PublicAudienceBundle = {
        keyId        : audienceKeyId,
        publicKeyJwk : audiencePublicKey,
        sealedPrivateKey,
      };

      const write = await RecordsWrite.create({
        data             : ciphertext,
        dataFormat       : 'application/json',
        dateCreated      : descriptor.dateCreated,
        messageTimestamp : descriptor.messageTimestamp,
        module           : MODULE_URI,
        modulePath       : 'notebook/page',
        parentContextId  : ctx.notebookId,
        signer           : Jws.createSigner(alice),
        encryptionInput  : {
          initializationVector : iv,
          key                  : cek,
          keyEncryptionInputs  : [
            {
              algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
              derivationScheme : KeyDerivationScheme.ModulePath,
              keyId            : ctx.pageKeyId,
              publicKey        : ctx.pagePublicKey,
            },
            ...roleAudienceKeyInputs(ctx.roleAudiences),
          ],
          publicAudience: bundle,
        },
      });

      if (options?.commit !== false) {
        expect((await targetDwn.processMessage(alice.did, write.message, {
          dataStream: DataStream.fromBytes(ciphertext),
        })).status.code).toBe(202);
      }

      return {
        audienceKeyId,
        audiencePrivateKey,
        audiencePrivateKeyBytes,
        audiencePublicKey,
        bundle,
        cek,
        ciphertext,
        contextId,
        iv,
        latestWrite: write,
        recordId,
      };
    }

    async function publishPage(alice: Persona, page: PageFixture, targetDwn: Dwn = dwn): Promise<RecordsWrite> {
      await Time.minimalSleep();
      const publishWrite = await RecordsWrite.createFrom({
        recordsWriteMessage : page.latestWrite.message,
        published           : true,
        encryption          : {
          ...page.latestWrite.message.encryption!,
          disclosedAudienceKey : Encoder.bytesToBase64Url(page.audiencePrivateKeyBytes),
          disclosedCek         : Encoder.bytesToBase64Url(page.cek),
        },
        signer: Jws.createSigner(alice),
      });
      expect((await targetDwn.processMessage(alice.did, publishWrite.message)).status.code).toBe(202);
      page.latestWrite = publishWrite;
      return publishWrite;
    }

    async function withdrawPage(alice: Persona, page: PageFixture, targetDwn: Dwn = dwn): Promise<RecordsWrite> {
      await Time.minimalSleep();
      const {
        disclosedAudienceKey: _strippedAudience,
        disclosedCek: _strippedCek,
        ...privateEncryption
      } = page.latestWrite.message.encryption!;
      const withdrawWrite = await RecordsWrite.createFrom({
        recordsWriteMessage : page.latestWrite.message,
        published           : false,
        encryption          : privateEncryption,
        signer              : Jws.createSigner(alice),
      });
      expect((await targetDwn.processMessage(alice.did, withdrawWrite.message)).status.code).toBe(202);
      page.latestWrite = withdrawWrite;
      return withdrawWrite;
    }

    async function writeChild(input: {
      alice: Persona;
      author?: Persona;
      ctx: NotebookContext;
      page: PageFixture;
      childType: 'delta' | 'attachment' | 'note' | 'capped' | 'privateNote';
      moduleRole?: string;
      plaintext: Uint8Array;
      squash?: true;
      commit?: boolean;
      targetDwn?: Dwn;
    }): Promise<{ cek: Uint8Array; ciphertext: Uint8Array; write: RecordsWrite }> {
      const targetDwn = input.targetDwn ?? dwn;
      const author = input.author ?? input.alice;
      const modulePath = `notebook/page/${input.childType}`;
      const cek = TestDataGenerator.randomBytes(32);
      const iv = TestDataGenerator.randomBytes(16);
      const ciphertext = await Encryption.encrypt(ContentEncryptionAlgorithm.A256CTR, cek, iv, input.plaintext);

      const pathKeyMap = {
        attachment  : input.ctx.attachmentPublicKey,
        capped      : input.ctx.cappedPublicKey,
        delta       : input.ctx.deltaPublicKey,
        note        : input.ctx.notePublicKey,
        privateNote : input.ctx.privateNotePublicKey,
      };
      const dataFormatMap = {
        attachment  : 'application/octet-stream',
        capped      : 'text/plain',
        delta       : 'application/octet-stream',
        note        : 'text/plain',
        privateNote : 'text/plain',
      };
      const pathPublicKey = pathKeyMap[input.childType];
      const keyEncryptionInputs: X25519KeyEncryptionInput[] = [
        {
          algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
          derivationScheme : KeyDerivationScheme.ModulePath,
          keyId            : await Encryption.getKeyId(pathPublicKey),
          publicKey        : pathPublicKey,
        },
      ];

      if (input.childType === 'delta' || input.childType === 'attachment') {
        keyEncryptionInputs.push(...roleAudienceKeyInputs(input.ctx.roleAudiences));
      } else if (input.childType === 'note' || input.childType === 'privateNote') {
        keyEncryptionInputs.push(...roleAudienceKeyInputs(
          input.ctx.roleAudiences.filter((ra): boolean => ra.rolePath === 'notebook/editor'),
        ));
      }

      if (input.childType !== 'privateNote') {
        keyEncryptionInputs.push({
          algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
          derivationScheme : PUBLIC_AUDIENCE_DERIVATION_SCHEME,
          keyId            : input.page.audienceKeyId,
          module           : MODULE_URI,
          publicKey        : input.page.audiencePublicKey,
          rootContextId    : input.page.contextId,
          rootPath         : 'notebook/page',
        });
      }

      await Time.minimalSleep();
      const write = await RecordsWrite.create({
        data            : ciphertext,
        dataFormat      : dataFormatMap[input.childType],
        module          : MODULE_URI,
        modulePath,
        moduleRole      : input.moduleRole,
        parentContextId : input.page.contextId,
        schema          : input.childType === 'note' ? 'https://example.com/schemas/public-note' : undefined,
        signer          : Jws.createSigner(author),
        squash          : input.squash,
        encryptionInput : {
          initializationVector : iv,
          key                  : cek,
          keyEncryptionInputs,
        },
      });

      if (input.commit !== false) {
        expect((await targetDwn.processMessage(input.alice.did, write.message, {
          dataStream: DataStream.fromBytes(ciphertext),
        })).status.code).toBe(202);
      }

      return { cek, ciphertext, write };
    }

    async function assertOpaqueNotFoundAcrossAllMethods(
      tenant: string,
      filter: { module: string; modulePath: string; parentId: string; recordId: string; contextId?: string },
      targetDwn: Dwn = dwn,
    ): Promise<void> {
      const readMsg = await RecordsRead.create({ filter, publicAudience: true });
      const readReply = await targetDwn.processMessage(tenant, readMsg.message);
      expect(readReply.status).toEqual({ code: 404, detail: 'Not Found' });
      expect(readReply.entry).toBeUndefined();

      const { recordId: _omittedRecordId, ...collectionFilter } = filter;
      const queryMsg = await RecordsQuery.create({ filter: collectionFilter, publicAudience: true });
      const queryReply = await targetDwn.processMessage(tenant, queryMsg.message);
      expect(queryReply.status).toEqual({ code: 404, detail: 'Not Found' });
      expect(queryReply.entries).toBeUndefined();

      const countMsg = await RecordsCount.create({ filter: collectionFilter, publicAudience: true });
      const countReply = await targetDwn.processMessage(tenant, countMsg.message);
      expect(countReply.status).toEqual({ code: 404, detail: 'Not Found' });
      expect(countReply.count).toBeUndefined();

      const received: SubscriptionMessage[] = [];
      const subMsg = await RecordsSubscribe.create({ filter: collectionFilter, publicAudience: true });
      const subReply = await targetDwn.processMessage(tenant, subMsg.message, {
        subscriptionHandler: (msg): void => { received.push(msg); },
      });
      expect(subReply.status).toEqual({ code: 404, detail: 'Not Found' });
      expect(subReply.subscription).toBeUndefined();
      expect(subReply.entries).toBeUndefined();
      expect(received).toEqual([]);
    }

    it('should serve scoped Read, paginated Query, Count, and Subscribe (snapshot, live, squash, delete, cursor) for a live published page', async () => {
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const editor = await TestDataGenerator.generateDidKeyPersona();
      const admin = await TestDataGenerator.generateDidKeyPersona();
      const ctx = await setupNotebook(alice, { admin, editor });

      const pageA = await createPage(alice, ctx, 'Page A');
      const pageB = await createPage(alice, ctx, 'Page B (private)');

      // Write inline delta, editor delta, large external-DataStore attachment, mutable note, and unlisted privateNote under page A.
      const delta1Plain = Encoder.stringToBytes('delta-1-initial');
      const delta1 = await writeChild({ alice, ctx, page: pageA, childType: 'delta', plaintext: delta1Plain });

      const delta2Plain = Encoder.stringToBytes('delta-2-editor');
      const delta2 = await writeChild({
        alice, author: editor, ctx, page: pageA, childType: 'delta', moduleRole: 'notebook/editor', plaintext: delta2Plain,
      });

      const largeAttachmentPlain = TestDataGenerator.randomBytes(DwnConstant.maxDataSizeAllowedToBeEncoded + 64);
      const attachment1 = await writeChild({
        alice, author: editor, ctx, page: pageA, childType: 'attachment', moduleRole: 'notebook/editor', plaintext: largeAttachmentPlain,
      });

      const noteV1 = await writeChild({
        alice, ctx, page: pageA, childType: 'note', plaintext: Encoder.stringToBytes('note-v1'),
      });
      await Time.minimalSleep();
      const noteV2Plain = Encoder.stringToBytes('note-v2-updated');
      const noteV2Cek = TestDataGenerator.randomBytes(32);
      const noteV2Iv = TestDataGenerator.randomBytes(16);
      const noteV2Cipher = await Encryption.encrypt(ContentEncryptionAlgorithm.A256CTR, noteV2Cek, noteV2Iv, noteV2Plain);
      const noteV2 = await RecordsWrite.createFrom({
        recordsWriteMessage : noteV1.write.message,
        data                : noteV2Cipher,
        signer              : Jws.createSigner(alice),
        encryptionInput     : {
          initializationVector : noteV2Iv,
          key                  : noteV2Cek,
          keyEncryptionInputs  : [
            {
              algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
              derivationScheme : KeyDerivationScheme.ModulePath,
              keyId            : await Encryption.getKeyId(ctx.notePublicKey),
              publicKey        : ctx.notePublicKey,
            },
            ...roleAudienceKeyInputs(ctx.roleAudiences.filter((ra): boolean => ra.rolePath === 'notebook/editor')),
            {
              algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
              derivationScheme : PUBLIC_AUDIENCE_DERIVATION_SCHEME,
              keyId            : pageA.audienceKeyId,
              module           : MODULE_URI,
              publicKey        : pageA.audiencePublicKey,
              rootContextId    : pageA.contextId,
              rootPath         : 'notebook/page',
            },
          ],
        },
      });
      expect((await dwn.processMessage(alice.did, noteV2.message, {
        dataStream: DataStream.fromBytes(noteV2Cipher),
      })).status.code).toBe(202);

      const privateNoteA = await writeChild({
        alice, ctx, page: pageA, childType: 'privateNote', plaintext: Encoder.stringToBytes('secret-note'),
      });
      const deltaB = await writeChild({
        alice, ctx, page: pageB, childType: 'delta', plaintext: Encoder.stringToBytes('page-b-delta'),
      });

      // Before publishing page A, every scoped request returns opaque 404.
      await assertOpaqueNotFoundAcrossAllMethods(alice.did, {
        module     : MODULE_URI,
        modulePath : 'notebook/page/delta',
        parentId   : pageA.recordId,
        recordId   : delta1.write.message.recordId,
      });

      // Publish page A with ONE metadata-only write.
      await publishPage(alice, pageA);

      // 1. Scoped RecordsRead on inline delta, external DataStore attachment, and updated mutable note.
      const readDelta1 = await RecordsRead.create({
        filter: {
          module     : MODULE_URI,
          modulePath : 'notebook/page/delta',
          parentId   : pageA.recordId,
          recordId   : delta1.write.message.recordId,
          contextId  : `${pageA.contextId}/${delta1.write.message.recordId}`,
        },
        publicAudience: true,
      });
      const readDelta1Reply = await dwn.processMessage(alice.did, readDelta1.message);
      expect(readDelta1Reply.status.code).toBe(200);
      expect(readDelta1Reply.entry!.recordsWrite).toEqual(delta1.write.message);
      expect('publishedAncestors' in readDelta1Reply).toBe(false);
      const decryptedDelta1 = await DataStream.toBytes(await Records.decryptWithPublicAudience(
        readDelta1Reply.entry!.recordsWrite!,
        readDelta1Reply.entry!.data!,
        pageA.audiencePrivateKeyBytes,
      ));
      expect(ArrayUtility.byteArraysEqual(decryptedDelta1, delta1Plain)).toBe(true);

      const readAttachment = await RecordsRead.create({
        filter: {
          module     : MODULE_URI,
          modulePath : 'notebook/page/attachment',
          parentId   : pageA.recordId,
          recordId   : attachment1.write.message.recordId,
          contextId  : pageA.contextId,
        },
        publicAudience: true,
      });
      const readAttachmentReply = await dwn.processMessage(alice.did, readAttachment.message);
      expect(readAttachmentReply.status.code).toBe(200);
      const decryptedAttachment = await DataStream.toBytes(await Records.decryptWithPublicAudience(
        readAttachmentReply.entry!.recordsWrite!,
        readAttachmentReply.entry!.data!,
        pageA.audiencePrivateKeyBytes,
      ));
      expect(ArrayUtility.byteArraysEqual(decryptedAttachment, largeAttachmentPlain)).toBe(true);

      const readUpdatedNote = await RecordsRead.create({
        filter: {
          module     : MODULE_URI,
          modulePath : 'notebook/page/note',
          parentId   : pageA.recordId,
          recordId   : noteV1.write.message.recordId,
          schema     : 'https://example.com/schemas/public-note',
        },
        publicAudience: true,
      });
      const readUpdatedNoteReply = await dwn.processMessage(alice.did, readUpdatedNote.message);
      expect(readUpdatedNoteReply.status.code).toBe(200);
      expect(readUpdatedNoteReply.entry!.initialWrite?.recordId).toBe(noteV1.write.message.recordId);
      const decryptedNote = await DataStream.toBytes(await Records.decryptWithPublicAudience(
        readUpdatedNoteReply.entry!.recordsWrite!,
        readUpdatedNoteReply.entry!.data!,
        pageA.audiencePrivateKeyBytes,
      ));
      expect(ArrayUtility.byteArraysEqual(decryptedNote, noteV2Plain)).toBe(true);

      // 2. Scoped paginated RecordsQuery & RecordsCount.
      const deltaFilter = {
        module     : MODULE_URI,
        modulePath : 'notebook/page/delta',
        parentId   : pageA.recordId,
      };
      const page1Query = await RecordsQuery.create({
        filter         : deltaFilter,
        dateSort       : DateSort.CreatedAscending,
        pagination     : { limit: 1 },
        publicAudience : true,
      });
      const page1Reply = await dwn.processMessage(alice.did, page1Query.message);
      expect(page1Reply.status.code).toBe(200);
      expect(page1Reply.entries).toHaveLength(1);
      expect(page1Reply.entries![0].recordId).toBe(delta1.write.message.recordId);
      expect(page1Reply.cursor).toBeDefined();

      const page2Query = await RecordsQuery.create({
        filter         : { ...deltaFilter, contextId: pageA.contextId },
        dateSort       : DateSort.CreatedAscending,
        pagination     : { limit: 1, cursor: page1Reply.cursor },
        publicAudience : true,
      });
      const page2Reply = await dwn.processMessage(alice.did, page2Query.message);
      expect(page2Reply.status.code).toBe(200);
      expect(page2Reply.entries).toHaveLength(1);
      expect(page2Reply.entries![0].recordId).toBe(delta2.write.message.recordId);

      // Narrowing filter by author works inside scoped Query & Count.
      const editorOnlyCount = await RecordsCount.create({
        filter         : { ...deltaFilter, author: editor.did },
        publicAudience : true,
      });
      const editorOnlyCountReply = await dwn.processMessage(alice.did, editorOnlyCount.message);
      expect(editorOnlyCountReply.status.code).toBe(200);
      expect(editorOnlyCountReply.count).toBe(1);

      const allDeltasCount = await RecordsCount.create({ filter: deltaFilter, publicAudience: true });
      const allDeltasCountReply = await dwn.processMessage(alice.did, allDeltasCount.message);
      expect(allDeltasCountReply.status.code).toBe(200);
      expect(allDeltasCountReply.count).toBe(2);

      // 3. Normal anonymous routes WITHOUT publicAudience: true NEVER expose listed children.
      const broadRead = await RecordsRead.create({ filter: { recordId: delta1.write.message.recordId } });
      expect((await dwn.processMessage(alice.did, broadRead.message)).status.code).toBe(401);

      const broadQuery = await RecordsQuery.create({ filter: deltaFilter });
      const broadQueryReply = await dwn.processMessage(alice.did, broadQuery.message);
      expect(broadQueryReply.status.code).toBe(200);
      expect(broadQueryReply.entries).toHaveLength(0);

      const broadCount = await RecordsCount.create({ filter: deltaFilter });
      const broadCountReply = await dwn.processMessage(alice.did, broadCount.message);
      expect(broadCountReply.status.code).toBe(200);
      expect(broadCountReply.count).toBe(0);

      const broadSubEvents: SubscriptionMessage[] = [];
      const broadSub = await RecordsSubscribe.create({ filter: deltaFilter });
      const broadSubReply = await dwn.processMessage(alice.did, broadSub.message, {
        subscriptionHandler: (msg): void => { broadSubEvents.push(msg); },
      });
      expect(broadSubReply.status.code).toBe(200);
      expect(broadSubReply.entries).toHaveLength(0);

      // Unlisted child and sibling page B remain opaque 404.
      await assertOpaqueNotFoundAcrossAllMethods(alice.did, {
        module     : MODULE_URI,
        modulePath : 'notebook/page/privateNote',
        parentId   : pageA.recordId,
        recordId   : privateNoteA.write.message.recordId,
      });
      await assertOpaqueNotFoundAcrossAllMethods(alice.did, {
        module     : MODULE_URI,
        modulePath : 'notebook/page/delta',
        parentId   : pageB.recordId,
        recordId   : deltaB.write.message.recordId,
      });
      // Wrong parentId (page B's child requested under page A) returns opaque 404 on Read.
      const crossParentRead = await RecordsRead.create({
        filter: {
          module     : MODULE_URI,
          modulePath : 'notebook/page/delta',
          parentId   : pageA.recordId,
          recordId   : deltaB.write.message.recordId,
        },
        publicAudience: true,
      });
      expect((await dwn.processMessage(alice.did, crossParentRead.message)).status).toEqual({ code: 404, detail: 'Not Found' });

      // 4. Scoped RecordsSubscribe: snapshot + live editor write + parent edit (consumed internally) + admin squash + admin co-delete.
      const liveMessages: SubscriptionMessage[] = [];
      const scopedSub = await RecordsSubscribe.create({
        filter         : deltaFilter,
        dateSort       : DateSort.CreatedAscending,
        publicAudience : true,
      });
      const scopedSubReply = await dwn.processMessage(alice.did, scopedSub.message, {
        subscriptionHandler: (msg): void => { liveMessages.push(msg); },
      });
      expect(scopedSubReply.status.code).toBe(200);
      expect(scopedSubReply.entries!.map((entry): string => entry.recordId)).toEqual([
        delta1.write.message.recordId,
        delta2.write.message.recordId,
      ]);

      // Live editor delta write.
      const delta3Plain = Encoder.stringToBytes('delta-3-live-editor');
      const delta3 = await writeChild({
        alice, author: editor, ctx, page: pageA, childType: 'delta', moduleRole: 'notebook/editor', plaintext: delta3Plain,
      });
      await Poller.pollUntilSuccessOrTimeout(async () => {
        expect(liveMessages.filter((msg): msg is SubscriptionEvent => msg.type === 'event')).toHaveLength(1);
      });
      const cursorAfterDelta3 = (liveMessages[0] as SubscriptionEvent).cursor;

      // Update page A while keeping it published: parent watch consumes it internally (never forwarded!).
      await Time.minimalSleep();
      const pageMetaUpdate = await RecordsWrite.createFrom({
        recordsWriteMessage : pageA.latestWrite.message,
        tags                : { revised: true },
        signer              : Jws.createSigner(alice),
      });
      expect((await dwn.processMessage(alice.did, pageMetaUpdate.message)).status.code).toBe(202);
      pageA.latestWrite = pageMetaUpdate;

      // Admin squash write (purges pre-squash deltas, then add a post-squash delta and co-delete it).
      const squashPlain = Encoder.stringToBytes('delta-4-admin-squash');
      const squashDelta = await writeChild({
        alice, author: admin, ctx, page: pageA, childType: 'delta', moduleRole: 'notebook/admin', plaintext: squashPlain, squash: true,
      });
      const postSquashDelta = await writeChild({
        alice, author: editor, ctx, page: pageA, childType: 'delta', moduleRole: 'notebook/editor', plaintext: Encoder.stringToBytes('delta-post-squash'),
      });

      // Admin co-delete of the post-squash delta.
      await Time.minimalSleep();
      const deletePostSquash = await RecordsDelete.create({
        recordId   : postSquashDelta.write.message.recordId,
        moduleRole : 'notebook/admin',
        signer     : Jws.createSigner(admin),
      });
      expect((await dwn.processMessage(alice.did, deletePostSquash.message)).status.code).toBe(202);

      await Poller.pollUntilSuccessOrTimeout(async () => {
        expect(liveMessages.filter((msg): msg is SubscriptionEvent => msg.type === 'event')).toHaveLength(4);
      });
      const deliveredRecordIds = liveMessages.map((msg): string => {
        expect(msg.type).toBe('event');
        const eventMsg = (msg as SubscriptionEvent).event.message;
        return Records.isRecordsWrite(eventMsg) ? eventMsg.recordId : (eventMsg as RecordsDeleteMessage).descriptor.recordId;
      });
      expect(deliveredRecordIds).toEqual([
        delta3.write.message.recordId,
        squashDelta.write.message.recordId,
        postSquashDelta.write.message.recordId,
        postSquashDelta.write.message.recordId,
      ]);
      // Page update was never forwarded; delete event carries initialWrite.
      expect(deliveredRecordIds).not.toContain(pageA.recordId);
      const deleteEvent = liveMessages[3] as SubscriptionEvent;
      expect(deleteEvent.event.message.descriptor.method).toBe(DwnMethodName.Delete);
      expect(deleteEvent.event.initialWrite?.recordId).toBe(postSquashDelta.write.message.recordId);
      // Normal broad anonymous subscriber still saw zero events.
      expect(broadSubEvents).toEqual([]);

      // Deleted child returns opaque 404 on scoped RecordsRead (never leaks tombstone).
      const readDeletedDelta = await RecordsRead.create({
        filter         : { ...deltaFilter, recordId: postSquashDelta.write.message.recordId },
        publicAudience : true,
      });
      const readDeletedReply = await dwn.processMessage(alice.did, readDeletedDelta.message);
      expect(readDeletedReply.status).toEqual({ code: 404, detail: 'Not Found' });
      expect(readDeletedReply.entry).toBeUndefined();

      // 5. Cursor catch-up mode replays missed squash + post-squash write + delete, suppresses parent edit, emits EOSE, and receives live events.
      const cursorMessages: SubscriptionMessage[] = [];
      const cursorSub = await RecordsSubscribe.create({
        filter         : deltaFilter,
        cursor         : cursorAfterDelta3,
        publicAudience : true,
      });
      const cursorSubReply = await dwn.processMessage(alice.did, cursorSub.message, {
        subscriptionHandler: (msg): void => { cursorMessages.push(msg); },
      });
      expect(cursorSubReply.status.code).toBe(200);
      expect(cursorMessages.map((msg): string => msg.type)).toEqual(['event', 'event', 'event', 'eose']);
      const replayedFirst = (cursorMessages[0] as SubscriptionEvent).event.message;
      const replayedSecond = (cursorMessages[1] as SubscriptionEvent).event.message;
      const replayedThird = (cursorMessages[2] as SubscriptionEvent).event.message;
      expect(Records.isRecordsWrite(replayedFirst) && replayedFirst.recordId).toBe(squashDelta.write.message.recordId);
      expect(Records.isRecordsWrite(replayedSecond) && replayedSecond.recordId).toBe(postSquashDelta.write.message.recordId);
      expect(replayedThird.descriptor.method).toBe(DwnMethodName.Delete);

      // Subsequent live event arrives on the cursor subscription too.
      const delta5 = await writeChild({
        alice, author: editor, ctx, page: pageA, childType: 'delta', moduleRole: 'notebook/editor', plaintext: Encoder.stringToBytes('delta-5'),
      });
      await Poller.pollUntilSuccessOrTimeout(async () => {
        expect(cursorMessages).toHaveLength(5);
      });
      const liveCursorEvent = (cursorMessages[4] as SubscriptionEvent).event.message;
      expect(Records.isRecordsWrite(liveCursorEvent) && liveCursorEvent.recordId).toBe(delta5.write.message.recordId);

      // Invalid cursor still returns 410 ProgressGap.
      const gapSub = await RecordsSubscribe.create({
        filter         : deltaFilter,
        cursor         : { ...cursorAfterDelta3, streamId: 'mismatched-stream' },
        publicAudience : true,
      });
      const gapReply = await dwn.processMessage(alice.did, gapSub.message, { subscriptionHandler: (): void => {} });
      expect(gapReply.status.code).toBe(410);

      await broadSubReply.subscription!.close();
      await scopedSubReply.subscription!.close();
      await cursorSubReply.subscription!.close();
    });

    it('should return opaque 404 for withdrawn, deleted, missing, unlisted, wrong-module, and dataless-replica pages', async () => {
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const ctx = await setupNotebook(alice);
      const pageA = await createPage(alice, ctx, 'Lifecycle Page');
      const delta1 = await writeChild({ alice, ctx, page: pageA, childType: 'delta', plaintext: Encoder.stringToBytes('d1') });
      await publishPage(alice, pageA);

      // Verify pagination page 2 returns opaque 404 if page is withdrawn between pages.
      await writeChild({ alice, ctx, page: pageA, childType: 'delta', plaintext: Encoder.stringToBytes('d2') });
      const deltaFilter = { module: MODULE_URI, modulePath: 'notebook/page/delta', parentId: pageA.recordId };
      const p1 = await dwn.processMessage(alice.did, (await RecordsQuery.create({
        filter: deltaFilter, pagination: { limit: 1 }, publicAudience: true,
      })).message);
      expect(p1.status.code).toBe(200);
      expect(p1.cursor).toBeDefined();

      // Withdraw page A -> opaque 404 across Read, Query (including page 2), Count, Subscribe.
      await withdrawPage(alice, pageA);
      const p2 = await dwn.processMessage(alice.did, (await RecordsQuery.create({
        filter: deltaFilter, pagination: { limit: 1, cursor: p1.cursor }, publicAudience: true,
      })).message);
      expect(p2.status).toEqual({ code: 404, detail: 'Not Found' });
      await assertOpaqueNotFoundAcrossAllMethods(alice.did, { ...deltaFilter, recordId: delta1.write.message.recordId });

      // Republish restores access.
      await publishPage(alice, pageA);
      const republishedCount = await dwn.processMessage(alice.did, (await RecordsCount.create({
        filter: deltaFilter, publicAudience: true,
      })).message);
      expect(republishedCount.status.code).toBe(200);
      expect(republishedCount.count).toBe(2);

      // Soft delete page A -> opaque 404 across all 4 methods.
      await Time.minimalSleep();
      const deletePage = await RecordsDelete.create({ recordId: pageA.recordId, signer: Jws.createSigner(alice) });
      expect((await dwn.processMessage(alice.did, deletePage.message)).status.code).toBe(202);
      await assertOpaqueNotFoundAcrossAllMethods(alice.did, { ...deltaFilter, recordId: delta1.write.message.recordId });

      // Missing page ID, uninstalled module URI, top-level path, and root path -> opaque 404.
      await assertOpaqueNotFoundAcrossAllMethods(alice.did, {
        module     : MODULE_URI,
        modulePath : 'notebook/page/delta',
        parentId   : 'nonexistent-page-id',
        recordId   : delta1.write.message.recordId,
      });
      await assertOpaqueNotFoundAcrossAllMethods(alice.did, {
        module     : 'https://example.com/modules/not-installed',
        modulePath : 'notebook/page/delta',
        parentId   : pageA.recordId,
        recordId   : delta1.write.message.recordId,
      });
      await assertOpaqueNotFoundAcrossAllMethods(alice.did, {
        module     : MODULE_URI,
        modulePath : 'notebook/page',
        parentId   : ctx.notebookId,
        recordId   : pageA.recordId,
      });
      await assertOpaqueNotFoundAcrossAllMethods(alice.did, {
        module     : MODULE_URI,
        modulePath : 'notebook',
        parentId   : ctx.notebookId,
        recordId   : ctx.notebookId,
      });

      // Fresh replica with retained dataless initial page ancestry before live publication arrives -> opaque 404 until live publish arrives.
      const replicaPage = await createPage(alice, ctx, 'Replica Page', { commit: false });
      const replicaChild = await writeChild({
        alice, ctx, page: replicaPage, childType: 'delta', plaintext: Encoder.stringToBytes('replica-delta'), commit: false,
      });
      expect((await dwn.applyReplicatedMessage(alice.did, replicaPage.latestWrite.message)).kind).toBe('Applied');
      expect((await dwn.applyReplicatedMessage(alice.did, replicaChild.write.message, {
        dataStream: DataStream.fromBytes(replicaChild.ciphertext),
      })).kind).toBe('Applied');

      const replicaFilter = {
        module     : MODULE_URI,
        modulePath : 'notebook/page/delta',
        parentId   : replicaPage.recordId,
        recordId   : replicaChild.write.message.recordId,
      };
      await assertOpaqueNotFoundAcrossAllMethods(alice.did, replicaFilter);

      // Once live published page write arrives with data, scoped serving becomes available.
      await Time.minimalSleep();
      const replicaPublish = await RecordsWrite.createFrom({
        recordsWriteMessage : replicaPage.latestWrite.message,
        data                : replicaPage.ciphertext,
        published           : true,
        encryption          : {
          ...replicaPage.latestWrite.message.encryption!,
          disclosedAudienceKey : Encoder.bytesToBase64Url(replicaPage.audiencePrivateKeyBytes),
          disclosedCek         : Encoder.bytesToBase64Url(replicaPage.cek),
        },
        signer: Jws.createSigner(alice),
      });
      expect((await dwn.applyReplicatedMessage(alice.did, replicaPublish.message, {
        dataStream: DataStream.fromBytes(replicaPage.ciphertext),
      })).kind).toBe('Applied');

      const readReplica = await dwn.processMessage(alice.did, (await RecordsRead.create({
        filter: replicaFilter, publicAudience: true,
      })).message);
      expect(readReplica.status.code).toBe(200);
      expect(readReplica.entry!.recordsWrite!.recordId).toBe(replicaChild.write.message.recordId);
    });

    it('should enforce $recordLimit occupancy on scoped Read, Query, Count, and Subscribe', async () => {
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const ctx = await setupNotebook(alice);
      const pageA = await createPage(alice, ctx, 'Capped Page');
      await publishPage(alice, pageA);

      // Write an older record and a newer record under `$recordLimit: { max: 1 }`; older is evicted from occupant set.
      const newer = await writeChild({ alice, ctx, page: pageA, childType: 'capped', plaintext: Encoder.stringToBytes('newer') });
      const olderTimestamp = Time.createOffsetTimestamp({ seconds: -10 }, newer.write.message.descriptor.dateCreated);
      const olderCek = TestDataGenerator.randomBytes(32);
      const olderIv = TestDataGenerator.randomBytes(16);
      const olderCipher = await Encryption.encrypt(ContentEncryptionAlgorithm.A256CTR, olderCek, olderIv, Encoder.stringToBytes('older'));
      const olderWrite = await RecordsWrite.create({
        data             : olderCipher,
        dataFormat       : 'text/plain',
        dateCreated      : olderTimestamp,
        messageTimestamp : olderTimestamp,
        module           : MODULE_URI,
        modulePath       : 'notebook/page/capped',
        parentContextId  : pageA.contextId,
        signer           : Jws.createSigner(alice),
        encryptionInput  : {
          initializationVector : olderIv,
          key                  : olderCek,
          keyEncryptionInputs  : [
            {
              algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
              derivationScheme : KeyDerivationScheme.ModulePath,
              keyId            : await Encryption.getKeyId(ctx.cappedPublicKey),
              publicKey        : ctx.cappedPublicKey,
            },
            {
              algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
              derivationScheme : PUBLIC_AUDIENCE_DERIVATION_SCHEME,
              keyId            : pageA.audienceKeyId,
              module           : MODULE_URI,
              publicKey        : pageA.audiencePublicKey,
              rootContextId    : pageA.contextId,
              rootPath         : 'notebook/page',
            },
          ],
        },
      });
      expect((await dwn.processMessage(alice.did, olderWrite.message, {
        dataStream: DataStream.fromBytes(olderCipher),
      })).status.code).toBe(202);

      const cappedFilter = { module: MODULE_URI, modulePath: 'notebook/page/capped', parentId: pageA.recordId };
      const countReply = await dwn.processMessage(alice.did, (await RecordsCount.create({
        filter: cappedFilter, publicAudience: true,
      })).message);
      expect(countReply.status.code).toBe(200);
      expect(countReply.count).toBe(1);

      const queryReply = await dwn.processMessage(alice.did, (await RecordsQuery.create({
        filter: cappedFilter, publicAudience: true,
      })).message);
      expect(queryReply.status.code).toBe(200);
      // `$recordLimit: { max: 1 }` retains the oldest occupant (`olderWrite`); `newer` is evicted.
      expect(queryReply.entries!.map((e): string => e.recordId)).toEqual([olderWrite.message.recordId]);

      const readEvicted = await dwn.processMessage(alice.did, (await RecordsRead.create({
        filter: { ...cappedFilter, recordId: newer.write.message.recordId }, publicAudience: true,
      })).message);
      expect(readEvicted.status).toEqual({ code: 404, detail: 'Not Found' });
    });

    it('should discard results and return opaque 404 on post-selection withdrawal race in Read, Query, and Count', async () => {
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const ctx = await setupNotebook(alice);
      const pageA = await createPage(alice, ctx, 'Race Page');
      const largeDelta = await writeChild({
        alice,
        ctx,
        page      : pageA,
        childType : 'delta',
        plaintext : TestDataGenerator.randomBytes(DwnConstant.maxDataSizeAllowedToBeEncoded + 32),
      });
      const deltaFilter = { module: MODULE_URI, modulePath: 'notebook/page/delta', parentId: pageA.recordId };

      // 1. RecordsRead post-selection withdrawal race (large external DataStore stream is canceled and discarded).
      await publishPage(alice, pageA);
      const originalQueryForRead = messageStore.query.bind(messageStore);
      let withdrewDuringRead = false;
      sinon.stub(messageStore, 'query').callsFake(async (tenant, filters, sort, pagination, options) => {
        const result = await originalQueryForRead(tenant, filters, sort, pagination, options);
        if (!withdrewDuringRead && filters.some((f): boolean => f.modulePath === 'notebook/page/delta')) {
          withdrewDuringRead = true;
          await withdrawPage(alice, pageA);
        }
        return result;
      });
      const readRaceReply = await dwn.processMessage(alice.did, (await RecordsRead.create({
        filter: { ...deltaFilter, recordId: largeDelta.write.message.recordId }, publicAudience: true,
      })).message);
      expect(withdrewDuringRead).toBe(true);
      expect(readRaceReply.status).toEqual({ code: 404, detail: 'Not Found' });
      expect(readRaceReply.entry).toBeUndefined();
      sinon.restore();

      // 2. RecordsQuery post-selection withdrawal race.
      await publishPage(alice, pageA);
      const originalQueryForQuery = messageStore.query.bind(messageStore);
      let withdrewDuringQuery = false;
      sinon.stub(messageStore, 'query').callsFake(async (tenant, filters, sort, pagination, options) => {
        const result = await originalQueryForQuery(tenant, filters, sort, pagination, options);
        if (!withdrewDuringQuery && filters.some((f): boolean => f.modulePath === 'notebook/page/delta')) {
          withdrewDuringQuery = true;
          await withdrawPage(alice, pageA);
        }
        return result;
      });
      const queryRaceReply = await dwn.processMessage(alice.did, (await RecordsQuery.create({
        filter: deltaFilter, publicAudience: true,
      })).message);
      expect(withdrewDuringQuery).toBe(true);
      expect(queryRaceReply.status).toEqual({ code: 404, detail: 'Not Found' });
      expect(queryRaceReply.entries).toBeUndefined();
      sinon.restore();

      // 3. RecordsCount post-selection withdrawal race.
      await publishPage(alice, pageA);
      const originalCount = messageStore.count.bind(messageStore);
      let withdrewDuringCount = false;
      sinon.stub(messageStore, 'count').callsFake(async (tenant, filters, sort, options) => {
        const count = await originalCount(tenant, filters, sort, options);
        if (!withdrewDuringCount && filters.some((f): boolean => f.modulePath === 'notebook/page/delta')) {
          withdrewDuringCount = true;
          await withdrawPage(alice, pageA);
        }
        return count;
      });
      const countRaceReply = await dwn.processMessage(alice.did, (await RecordsCount.create({
        filter: deltaFilter, publicAudience: true,
      })).message);
      expect(withdrewDuringCount).toBe(true);
      expect(countRaceReply.status).toEqual({ code: 404, detail: 'Not Found' });
      expect(countRaceReply.count).toBeUndefined();
    });

    it('should close idle RecordsSubscribe with RecordsSubscribeDeliveryAuthorizationFailed on page withdrawal or deletion', async () => {
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const editor = await TestDataGenerator.generateDidKeyPersona();
      const ctx = await setupNotebook(alice, { editor });

      // Part A: withdrawal while children are completely idle.
      const pageA = await createPage(alice, ctx, 'Idle Withdraw Page');
      await writeChild({ alice, ctx, page: pageA, childType: 'delta', plaintext: Encoder.stringToBytes('initial') });
      await publishPage(alice, pageA);

      const receivedA: SubscriptionMessage[] = [];
      const subA = await dwn.processMessage(alice.did, (await RecordsSubscribe.create({
        filter         : { module: MODULE_URI, modulePath: 'notebook/page/delta', parentId: pageA.recordId },
        publicAudience : true,
      })).message, {
        subscriptionHandler: (msg): void => { receivedA.push(msg); },
      });
      expect(subA.status.code).toBe(200);
      expect(subA.entries).toHaveLength(1);
      const closeSpyA = sinon.spy(subA.subscription!, 'close');

      // Withdraw page A without writing any child record.
      await withdrawPage(alice, pageA);

      await Poller.pollUntilSuccessOrTimeout(async () => {
        expect(receivedA.filter((msg): boolean => msg.type === 'error')).toHaveLength(1);
      });
      expect(receivedA).toHaveLength(1);
      expect(receivedA[0].type === 'error' && receivedA[0].error.code).toBe(DwnErrorCode.RecordsSubscribeDeliveryAuthorizationFailed);
      expect(closeSpyA.calledOnce).toBe(true);

      // Subsequent child write is never delivered after withdrawal.
      await writeChild({
        alice, author: editor, ctx, page: pageA, childType: 'delta', moduleRole: 'notebook/editor', plaintext: Encoder.stringToBytes('after-withdraw'),
      });
      await Time.minimalSleep();
      expect(receivedA).toHaveLength(1);

      // Part B: deletion of page B while children are completely idle.
      const pageB = await createPage(alice, ctx, 'Idle Delete Page');
      await publishPage(alice, pageB);

      const receivedB: SubscriptionMessage[] = [];
      const subB = await dwn.processMessage(alice.did, (await RecordsSubscribe.create({
        filter         : { module: MODULE_URI, modulePath: 'notebook/page/delta', parentId: pageB.recordId },
        publicAudience : true,
      })).message, {
        subscriptionHandler: (msg): void => { receivedB.push(msg); },
      });
      expect(subB.status.code).toBe(200);
      const closeSpyB = sinon.spy(subB.subscription!, 'close');

      await Time.minimalSleep();
      const deletePageB = await RecordsDelete.create({ recordId: pageB.recordId, signer: Jws.createSigner(alice) });
      expect((await dwn.processMessage(alice.did, deletePageB.message)).status.code).toBe(202);

      await Poller.pollUntilSuccessOrTimeout(async () => {
        expect(receivedB.filter((msg): boolean => msg.type === 'error')).toHaveLength(1);
      });
      expect(receivedB).toHaveLength(1);
      expect(receivedB[0].type === 'error' && receivedB[0].error.code).toBe(DwnErrorCode.RecordsSubscribeDeliveryAuthorizationFailed);
      expect(closeSpyB.calledOnce).toBe(true);
    });

    it('should handle RecordsSubscribe withdrawal races, AbortSignal cancellation, throwing listeners, and backpressure cleanly', async () => {
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const ctx = await setupNotebook(alice);
      const pageA = await createPage(alice, ctx, 'Sub Races Page');
      const d1 = await writeChild({ alice, ctx, page: pageA, childType: 'delta', plaintext: Encoder.stringToBytes('d1') });
      await publishPage(alice, pageA);

      const deltaFilter = { module: MODULE_URI, modulePath: 'notebook/page/delta', parentId: pageA.recordId };

      // Capture a cursor before d2 so cursor-mode tests can replay d2 and d3.
      const probeEvents: SubscriptionEvent[] = [];
      const probeSub = await dwn.processMessage(alice.did, (await RecordsSubscribe.create({
        filter: deltaFilter, publicAudience: true,
      })).message, {
        subscriptionHandler: (msg): void => {
          if (msg.type === 'event') {
            probeEvents.push(msg);
          }
        },
      });
      expect(probeSub.status.code).toBe(200);
      await writeChild({ alice, ctx, page: pageA, childType: 'delta', plaintext: Encoder.stringToBytes('probe') });
      await Poller.pollUntilSuccessOrTimeout(async () => {
        expect(probeEvents).toHaveLength(1);
      });
      const cursorBeforeReplay = probeEvents[0].cursor;
      await probeSub.subscription!.close();

      await writeChild({ alice, ctx, page: pageA, childType: 'delta', plaintext: Encoder.stringToBytes('replay-1') });
      await writeChild({ alice, ctx, page: pageA, childType: 'delta', plaintext: Encoder.stringToBytes('replay-2') });

      // 1. Snapshot mode: post-registration withdrawal race -> closes subscription, returns opaque 404, zero events leaked.
      const originalSubscribe = eventLog.subscribe.bind(eventLog);
      let postRegCloseCount = 0;
      sinon.stub(eventLog, 'subscribe').callsFake(async (...args): Promise<EventSubscription> => {
        const sub = await originalSubscribe(...args);
        const origClose = sub.close.bind(sub);
        sub.close = async (): Promise<void> => { postRegCloseCount++; await origClose(); };
        await withdrawPage(alice, pageA);
        return sub;
      });
      const postRegReceived: SubscriptionMessage[] = [];
      const postRegReply = await dwn.processMessage(alice.did, (await RecordsSubscribe.create({
        filter: deltaFilter, publicAudience: true,
      })).message, {
        subscriptionHandler: (msg): void => { postRegReceived.push(msg); },
      });
      expect(postRegReply.status).toEqual({ code: 404, detail: 'Not Found' });
      expect(postRegReply.subscription).toBeUndefined();
      expect(postRegCloseCount).toBe(1);
      expect(postRegReceived).toEqual([]);
      sinon.restore();

      // 2. Snapshot mode: post-snapshot withdrawal race -> discards snapshot, closes subscription, returns opaque 404.
      await publishPage(alice, pageA);
      const origQuery = messageStore.query.bind(messageStore);
      let withdrewAfterSnapshot = false;
      sinon.stub(messageStore, 'query').callsFake(async (tenant, filters, sort, pagination, options) => {
        const res = await origQuery(tenant, filters, sort, pagination, options);
        if (!withdrewAfterSnapshot && filters.some((f): boolean => f.modulePath === 'notebook/page/delta')) {
          withdrewAfterSnapshot = true;
          await withdrawPage(alice, pageA);
        }
        return res;
      });
      const postSnapReceived: SubscriptionMessage[] = [];
      const postSnapReply = await dwn.processMessage(alice.did, (await RecordsSubscribe.create({
        filter: deltaFilter, publicAudience: true,
      })).message, {
        subscriptionHandler: (msg): void => { postSnapReceived.push(msg); },
      });
      expect(withdrewAfterSnapshot).toBe(true);
      expect(postSnapReply.status).toEqual({ code: 404, detail: 'Not Found' });
      expect(postSnapReply.entries).toBeUndefined();
      expect(postSnapReply.subscription).toBeUndefined();
      expect(postSnapReceived).toEqual([]);
      sinon.restore();

      // 3. Cursor mode: pre-EOSE withdrawal (post-initial-check, pre-registration) -> returns opaque 404, zero events/EOSE delivered.
      await publishPage(alice, pageA);
      let withdrewBeforeCursorSubscribe = false;
      sinon.stub(eventLog, 'subscribe').callsFake(async (...args): Promise<EventSubscription> => {
        if (!withdrewBeforeCursorSubscribe) {
          withdrewBeforeCursorSubscribe = true;
          await withdrawPage(alice, pageA);
        }
        return originalSubscribe(...args);
      });
      const preEoseReceived: SubscriptionMessage[] = [];
      const preEoseReply = await dwn.processMessage(alice.did, (await RecordsSubscribe.create({
        filter: deltaFilter, cursor: cursorBeforeReplay, publicAudience: true,
      })).message, {
        subscriptionHandler: (msg): void => { preEoseReceived.push(msg); },
      });
      expect(preEoseReply.status).toEqual({ code: 404, detail: 'Not Found' });
      expect(preEoseReply.subscription).toBeUndefined();
      expect(preEoseReceived).toEqual([]);
      sinon.restore();

      // 4. Cursor mode: withdrawal AFTER EOSE before handle returns -> emits terminal error, closes, returns opaque 404.
      await publishPage(alice, pageA);
      let postEoseCloseCount = 0;
      sinon.stub(eventLog, 'subscribe').callsFake(async (...args): Promise<EventSubscription> => {
        const sub = await originalSubscribe(...args);
        const origClose = sub.close.bind(sub);
        sub.close = async (): Promise<void> => { postEoseCloseCount++; await origClose(); };
        await withdrawPage(alice, pageA);
        return sub;
      });
      const postEoseReceived: SubscriptionMessage[] = [];
      const postEoseReply = await dwn.processMessage(alice.did, (await RecordsSubscribe.create({
        filter: deltaFilter, cursor: cursorBeforeReplay, publicAudience: true,
      })).message, {
        subscriptionHandler: (msg): void => { postEoseReceived.push(msg); },
      });
      expect(postEoseReply.status).toEqual({ code: 404, detail: 'Not Found' });
      expect(postEoseReply.subscription).toBeUndefined();
      expect(postEoseCloseCount).toBe(1);
      expect(postEoseReceived.at(-1)?.type).toBe('error');
      sinon.restore();

      // 5. Cursor mode: mid-replay withdrawal after 1st delivered event -> emits terminal error, closes, returns opaque 404 (not 200!).
      await publishPage(alice, pageA);
      const midReplayReceived: SubscriptionMessage[] = [];
      let withdrewMidReplay = false;
      const midReplayReply = await dwn.processMessage(alice.did, (await RecordsSubscribe.create({
        filter: deltaFilter, cursor: cursorBeforeReplay, publicAudience: true,
      })).message, {
        subscriptionHandler: async (msg): Promise<void> => {
          midReplayReceived.push(msg);
          if (!withdrewMidReplay && msg.type === 'event') {
            withdrewMidReplay = true;
            await withdrawPage(alice, pageA);
          }
        },
      });
      expect(midReplayReply.status).toEqual({ code: 404, detail: 'Not Found' });
      expect(midReplayReply.subscription).toBeUndefined();
      expect(midReplayReceived.map((m): string => m.type)).toEqual(['event', 'error']);
      expect(midReplayReceived[1].type === 'error' && midReplayReceived[1].error.code)
        .toBe(DwnErrorCode.RecordsSubscribeDeliveryAuthorizationFailed);

      // 6. AbortSignal cancellation: pre-aborted & mid-setup abort never return a live 200 handle.
      await publishPage(alice, pageA);
      const aborted = new AbortController();
      aborted.abort(new Error('scoped subscribe aborted'));
      await expect(dwn.processMessage(alice.did, (await RecordsSubscribe.create({
        filter: deltaFilter, publicAudience: true,
      })).message, {
        subscriptionHandler : (): void => {},
        subscriptionSignal  : aborted.signal,
      })).rejects.toThrow('scoped subscribe aborted');

      const abortedCursorMessages: SubscriptionMessage[] = [];
      const abortedCursorReply = await dwn.processMessage(alice.did, (await RecordsSubscribe.create({
        filter: deltaFilter, cursor: cursorBeforeReplay, publicAudience: true,
      })).message, {
        subscriptionHandler : (msg): void => { abortedCursorMessages.push(msg); },
        subscriptionSignal  : aborted.signal,
      });
      expect(abortedCursorReply.status.code).toBe(500);
      expect(abortedCursorReply.subscription).toBeUndefined();
      expect(abortedCursorMessages).toEqual([]);

      // Mid-setup abort during snapshot subscribe closes subscription and rejects without returning 200.
      const midAbort = new AbortController();
      let midAbortCloseCount = 0;
      sinon.stub(eventLog, 'subscribe').callsFake(async (...args): Promise<EventSubscription> => {
        const sub = await originalSubscribe(...args);
        const origClose = sub.close.bind(sub);
        sub.close = async (): Promise<void> => { midAbortCloseCount++; await origClose(); };
        midAbort.abort(new Error('mid-setup abort'));
        return sub;
      });
      await expect(dwn.processMessage(alice.did, (await RecordsSubscribe.create({
        filter: deltaFilter, publicAudience: true,
      })).message, {
        subscriptionHandler : (): void => {},
        subscriptionSignal  : midAbort.signal,
      })).rejects.toThrow('mid-setup abort');
      expect(midAbortCloseCount).toBe(1);
      sinon.restore();

      // 7. Throwing listener during cursor-mode replay closes cleanly and returns 500 (never returns live 200!).
      const throwReplayReply = await dwn.processMessage(alice.did, (await RecordsSubscribe.create({
        filter: deltaFilter, cursor: cursorBeforeReplay, publicAudience: true,
      })).message, {
        subscriptionHandler: (): void => { throw new Error('replay listener boom'); },
      });
      expect(throwReplayReply.status.code).toBe(500);
      expect(throwReplayReply.subscription).toBeUndefined();

      // 8. Throwing listener during live delivery closes subscription and stops further events.
      const liveThrowReceived: SubscriptionMessage[] = [];
      const liveThrowSub = await dwn.processMessage(alice.did, (await RecordsSubscribe.create({
        filter: deltaFilter, publicAudience: true,
      })).message, {
        subscriptionHandler: (msg): void => {
          liveThrowReceived.push(msg);
          throw new Error('live listener boom');
        },
      });
      expect(liveThrowSub.status.code).toBe(200);
      const liveThrowCloseSpy = sinon.spy(liveThrowSub.subscription!, 'close');
      await writeChild({ alice, ctx, page: pageA, childType: 'delta', plaintext: Encoder.stringToBytes('trigger-throw') });
      await Poller.pollUntilSuccessOrTimeout(async () => {
        expect(liveThrowCloseSpy.calledOnce).toBe(true);
      });
      await writeChild({ alice, ctx, page: pageA, childType: 'delta', plaintext: Encoder.stringToBytes('after-throw') });
      await Time.minimalSleep();
      expect(liveThrowReceived).toHaveLength(1);

      // 9. Slow async listener preserves backpressure and strict ordering.
      const order: string[] = [];
      let releaseFirst!: () => void;
      const firstStarted = new Promise<void>((resolve): void => {
        const firstGate = new Promise<void>((r): void => { releaseFirst = r; });
        void (async (): Promise<void> => {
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
                resolve();
                await firstGate;
              }
              order.push(`end:${id}`);
            },
          });
          expect(bpSub.status.code).toBe(200);
          const bp1 = await writeChild({ alice, ctx, page: pageA, childType: 'delta', plaintext: Encoder.stringToBytes('bp-1') });
          const bp2 = await writeChild({ alice, ctx, page: pageA, childType: 'delta', plaintext: Encoder.stringToBytes('bp-2') });
          await firstStarted;
          await Time.minimalSleep();
          // Second event must not start before the first async listener settles.
          expect(order).toEqual([`start:${bp1.write.message.recordId}`]);
          releaseFirst();
          await Poller.pollUntilSuccessOrTimeout(async () => {
            expect(order).toEqual([
              `start:${bp1.write.message.recordId}`,
              `end:${bp1.write.message.recordId}`,
              `start:${bp2.write.message.recordId}`,
              `end:${bp2.write.message.recordId}`,
            ]);
          });
          await bpSub.subscription!.close();
        })();
      });
      await firstStarted;
      // Wait for the inner backpressure sequence to complete cleanly.
      await Poller.pollUntilSuccessOrTimeout(async () => {
        expect(order).toHaveLength(4);
      });

      // Silence unused variable warning by verifying d1 is still readable.
      const checkD1 = await dwn.processMessage(alice.did, (await RecordsRead.create({
        filter: { ...deltaFilter, recordId: d1.write.message.recordId }, publicAudience: true,
      })).message);
      expect(checkD1.status.code).toBe(200);
    });

    it('should reject invalid publicAudience: true requests with 400 and never leak private contextId', async () => {
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const bob = await TestDataGenerator.generateDidKeyPersona();
      const ctx = await setupNotebook(alice);
      const pageA = await createPage(alice, ctx, 'Public Page');
      const pageB = await createPage(alice, ctx, 'Private Page');
      const dA = await writeChild({ alice, ctx, page: pageA, childType: 'delta', plaintext: Encoder.stringToBytes('a') });
      await publishPage(alice, pageA);

      const baseFilter = {
        module     : MODULE_URI,
        modulePath : 'notebook/page/delta',
        parentId   : pageA.recordId,
      };

      // 1. Signed requests rejected with 400 across all 4 methods.
      for (const signer of [alice, bob]) {
        const signedRead = await RecordsRead.create({
          filter: { ...baseFilter, recordId: dA.write.message.recordId }, publicAudience: true, signer: Jws.createSigner(signer),
        });
        expect((await dwn.processMessage(alice.did, signedRead.message)).status).toEqual(expect.objectContaining({
          code: 400, errorCode: DwnErrorCode.RecordsPublicAudienceRequestMustBeAnonymous,
        }));

        const signedQuery = await RecordsQuery.create({
          filter: baseFilter, publicAudience: true, signer: Jws.createSigner(signer),
        });
        expect((await dwn.processMessage(alice.did, signedQuery.message)).status).toEqual(expect.objectContaining({
          code: 400, errorCode: DwnErrorCode.RecordsPublicAudienceRequestMustBeAnonymous,
        }));

        const signedCount = await RecordsCount.create({
          filter: baseFilter, publicAudience: true, signer: Jws.createSigner(signer),
        });
        expect((await dwn.processMessage(alice.did, signedCount.message)).status).toEqual(expect.objectContaining({
          code: 400, errorCode: DwnErrorCode.RecordsPublicAudienceRequestMustBeAnonymous,
        }));

        const signedSub = await RecordsSubscribe.create({
          filter: baseFilter, publicAudience: true, signer: Jws.createSigner(signer),
        });
        expect((await dwn.processMessage(alice.did, signedSub.message, { subscriptionHandler: (): void => {} })).status).toEqual(
          expect.objectContaining({ code: 400, errorCode: DwnErrorCode.RecordsPublicAudienceRequestMustBeAnonymous }),
        );
      }

      // 2. permissionGrantId & includeReplicationSupport rejected with 400.
      const grantQuery = await RecordsQuery.create({ filter: baseFilter, permissionGrantId: 'grant-1', publicAudience: true });
      expect((await dwn.processMessage(alice.did, grantQuery.message)).status).toEqual(expect.objectContaining({
        code: 400, errorCode: DwnErrorCode.RecordsPublicAudienceRequestMustBeAnonymous,
      }));

      const replRead = await RecordsRead.create({
        filter: { ...baseFilter, recordId: dA.write.message.recordId }, includeReplicationSupport: true, publicAudience: true,
      });
      expect((await dwn.processMessage(alice.did, replRead.message)).status).toEqual(expect.objectContaining({
        code: 400, errorCode: DwnErrorCode.RecordsPublicAudienceRequestMustBeAnonymous,
      }));

      // 3. Schema rejects publicAudience: false.
      const invalidFlagMsg = {
        descriptor: {
          interface        : DwnInterfaceName.Records,
          method           : DwnMethodName.Query,
          messageTimestamp : Time.getCurrentTimestamp(),
          filter           : baseFilter,
          publicAudience   : false,
        },
      };
      expect((await dwn.processMessage(alice.did, invalidFlagMsg)).status.code).toBe(400);

      // 4. Missing required filter fields, array parentId, missing recordId on Read, and publication filters/sorts -> 400.
      const overDepthContextId = `${Array.from({ length: DwnConstant.maxRecordNestingDepth }, (_, i): string => `seg${i}`).join('/')}/${pageA.recordId}`;
      const badQueryFilters = [
        { modulePath: 'notebook/page/delta', parentId: pageA.recordId },
        { module: MODULE_URI, parentId: pageA.recordId },
        { module: MODULE_URI, modulePath: 'notebook/page/delta' },
        { module: MODULE_URI, modulePath: 'notebook/page/delta', parentId: [pageA.recordId] },
        { ...baseFilter, published: true },
        { ...baseFilter, published: false },
        { ...baseFilter, datePublished: { from: Time.getCurrentTimestamp() } },
        { ...baseFilter, contextId: ctx.notebookId }, // broader ancestor context
        { ...baseFilter, contextId: pageB.contextId }, // sibling page mismatch
        { ...baseFilter, contextId: overDepthContextId }, // exceeds max nesting depth
        { ...baseFilter, contextId: `wrongNotebook/${pageA.recordId}` }, // wrong ancestor prefix on live public page
      ];
      for (const filter of badQueryFilters) {
        const q = await RecordsQuery.create({ filter, publicAudience: true });
        expect((await dwn.processMessage(alice.did, q.message)).status).toEqual(expect.objectContaining({
          code: 400, errorCode: DwnErrorCode.RecordsPublicAudienceFilterInvalid,
        }));

        const c = await RecordsCount.create({ filter, publicAudience: true });
        expect((await dwn.processMessage(alice.did, c.message)).status).toEqual(expect.objectContaining({
          code: 400, errorCode: DwnErrorCode.RecordsPublicAudienceFilterInvalid,
        }));

        const s = await RecordsSubscribe.create({ filter, publicAudience: true });
        expect((await dwn.processMessage(alice.did, s.message, { subscriptionHandler: (): void => {} })).status).toEqual(
          expect.objectContaining({ code: 400, errorCode: DwnErrorCode.RecordsPublicAudienceFilterInvalid }),
        );
      }

      // Missing recordId on RecordsRead -> 400.
      const readMissingRecordId = await RecordsRead.create({ filter: baseFilter, publicAudience: true });
      expect((await dwn.processMessage(alice.did, readMissingRecordId.message)).status).toEqual(expect.objectContaining({
        code: 400, errorCode: DwnErrorCode.RecordsPublicAudienceFilterInvalid,
      }));

      // ContextId mismatch on LIVE public page for RecordsRead -> 400.
      const readWrongPrefix = await RecordsRead.create({
        filter         : { ...baseFilter, recordId: dA.write.message.recordId, contextId: `wrongNotebook/${pageA.recordId}` },
        publicAudience : true,
      });
      expect((await dwn.processMessage(alice.did, readWrongPrefix.message)).status).toEqual(expect.objectContaining({
        code: 400, errorCode: DwnErrorCode.RecordsPublicAudienceFilterInvalid,
      }));

      // Same wrong ancestor prefix on PRIVATE page B MUST return opaque 404 (never leak private page contextId!).
      await assertOpaqueNotFoundAcrossAllMethods(alice.did, {
        module     : MODULE_URI,
        modulePath : 'notebook/page/delta',
        parentId   : pageB.recordId,
        recordId   : dA.write.message.recordId,
        contextId  : `wrongNotebook/${pageB.recordId}`,
      });

      // PublishedAscending / PublishedDescending rejected on Read, Query, Subscribe -> 400.
      for (const dateSort of [DateSort.PublishedAscending, DateSort.PublishedDescending]) {
        const r = await RecordsRead.create({
          filter: { ...baseFilter, recordId: dA.write.message.recordId }, dateSort, publicAudience: true,
        });
        expect((await dwn.processMessage(alice.did, r.message)).status).toEqual(expect.objectContaining({
          code: 400, errorCode: DwnErrorCode.RecordsPublicAudienceFilterInvalid,
        }));

        const q = await RecordsQuery.create({ filter: baseFilter, dateSort, publicAudience: true });
        expect((await dwn.processMessage(alice.did, q.message)).status).toEqual(expect.objectContaining({
          code: 400, errorCode: DwnErrorCode.RecordsPublicAudienceFilterInvalid,
        }));

        const s = await RecordsSubscribe.create({ filter: baseFilter, dateSort, publicAudience: true });
        expect((await dwn.processMessage(alice.did, s.message, { subscriptionHandler: (): void => {} })).status).toEqual(
          expect.objectContaining({ code: 400, errorCode: DwnErrorCode.RecordsPublicAudienceFilterInvalid }),
        );
      }
    });

    it('should route live page checks through ValidationStateReader.fetchLatestRecordState and reject tampered state', async () => {
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const ctx = await setupNotebook(alice);
      const pageA = await createPage(alice, ctx, 'Instrumented Page');
      const delta1 = await writeChild({
        alice, ctx, page: pageA, childType: 'delta', plaintext: Encoder.stringToBytes('d1'),
      });
      await publishPage(alice, pageA);

      recorder.clearRecordedReads();
      const readReply = await dwn.processMessage(alice.did, (await RecordsRead.create({
        filter: {
          module     : MODULE_URI,
          modulePath : 'notebook/page/delta',
          parentId   : pageA.recordId,
          recordId   : delta1.write.message.recordId,
        },
        publicAudience: true,
      })).message);
      expect(readReply.status.code).toBe(200);
      expect(recorder.reads.map((r): string => r.method)).toContain('fetchLatestRecordState');
      expect(recorder.reads.map((r): string => r.method)).toContain('fetchModuleDefinition');

      // Tampered disclosedAudienceKey on stored latest page state -> opaque 404 (integrity check fails closed).
      const tamperedPage: RecordsWriteMessage = structuredClone(pageA.latestWrite.message);
      tamperedPage.encryption!.disclosedAudienceKey = Encoder.bytesToBase64Url(TestDataGenerator.randomBytes(32));
      const fetchStub = sinon.stub(recorder, 'fetchLatestRecordState').resolves(tamperedPage);

      const tamperedReply = await dwn.processMessage(alice.did, (await RecordsQuery.create({
        filter: { module: MODULE_URI, modulePath: 'notebook/page/delta', parentId: pageA.recordId }, publicAudience: true,
      })).message);
      expect(tamperedReply.status).toEqual({ code: 404, detail: 'Not Found' });

      // Missing disclosedAudienceKey on stored latest page state -> opaque 404.
      const missingDisclosurePage: RecordsWriteMessage = structuredClone(pageA.latestWrite.message);
      delete missingDisclosurePage.encryption!.disclosedAudienceKey;
      fetchStub.resolves(missingDisclosurePage);
      const missingDisclosureReply = await dwn.processMessage(alice.did, (await RecordsQuery.create({
        filter: { module: MODULE_URI, modulePath: 'notebook/page/delta', parentId: pageA.recordId }, publicAudience: true,
      })).message);
      expect(missingDisclosureReply.status).toEqual({ code: 404, detail: 'Not Found' });
      fetchStub.restore();

      // Tampered child lacking a publicAudience keyEncryption entry -> opaque 404 on Read and omitted on Query.
      const originalQuery = messageStore.query.bind(messageStore);
      sinon.stub(messageStore, 'query').callsFake(async (tenant, filters, sort, pagination, options) => {
        const result = await originalQuery(tenant, filters, sort, pagination, options);
        if (filters.some((f): boolean => f.modulePath === 'notebook/page/delta')) {
          return {
            ...result,
            messages: result.messages.map((msg) => {
              const clone = structuredClone(msg) as RecordsWriteMessage;
              clone.encryption!.keyEncryption = clone.encryption!.keyEncryption.filter(
                (entry): boolean => entry.derivationScheme !== PUBLIC_AUDIENCE_DERIVATION_SCHEME,
              );
              return clone;
            }),
          };
        }
        return result;
      });
      const tamperedChildRead = await dwn.processMessage(alice.did, (await RecordsRead.create({
        filter: {
          module     : MODULE_URI,
          modulePath : 'notebook/page/delta',
          parentId   : pageA.recordId,
          recordId   : delta1.write.message.recordId,
        },
        publicAudience: true,
      })).message);
      expect(tamperedChildRead.status).toEqual({ code: 404, detail: 'Not Found' });

      const tamperedChildQuery = await dwn.processMessage(alice.did, (await RecordsQuery.create({
        filter: { module: MODULE_URI, modulePath: 'notebook/page/delta', parentId: pageA.recordId }, publicAudience: true,
      })).message);
      expect(tamperedChildQuery.status.code).toBe(200);
      expect(tamperedChildQuery.entries).toEqual([]);
      sinon.restore();

      // Cursor mode with empty catch-up where page is withdrawn before EOSE -> opaque 404, zero EOSE delivered.
      const subForCursor = await dwn.processMessage(alice.did, (await RecordsSubscribe.create({
        filter: { module: MODULE_URI, modulePath: 'notebook/page/delta', parentId: pageA.recordId }, publicAudience: true,
      })).message, { subscriptionHandler: (): void => {} });
      expect(subForCursor.status.code).toBe(200);
      await subForCursor.subscription!.close();
      const bounds = await eventLog.getReplayBounds(alice.did);
      const originalSubscribe = eventLog.subscribe.bind(eventLog);
      sinon.stub(eventLog, 'subscribe').callsFake(async (...args): Promise<EventSubscription> => {
        await withdrawPage(alice, pageA);
        return originalSubscribe(...args);
      });
      const emptyEoseReceived: SubscriptionMessage[] = [];
      const emptyEoseReply = await dwn.processMessage(alice.did, (await RecordsSubscribe.create({
        filter         : { module: MODULE_URI, modulePath: 'notebook/page/delta', parentId: pageA.recordId },
        cursor         : bounds!.latest,
        publicAudience : true,
      })).message, { subscriptionHandler: (msg): void => { emptyEoseReceived.push(msg); } });
      expect(emptyEoseReply.status).toEqual({ code: 404, detail: 'Not Found' });
      expect(emptyEoseReceived).toEqual([]);
    });
  });
}
