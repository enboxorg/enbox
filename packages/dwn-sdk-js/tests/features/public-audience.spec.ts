import type { DidResolver } from '@enbox/dids';
import type { EventLog } from '../../src/types/subscriptions.js';
import type { Persona } from '../utils/test-data-generator.js';
import type {
  DataStore,
  MessageStore,
  ModuleDefinition,
  PrivateKeyJwk,
  PublicAudienceBundle,
  PublicKeyJwk,
  RecordsWriteMessage,
  ResumableTaskStore,
  SourceRoleAudienceKeyEncryptionInput,
  X25519KeyEncryptionInput,
} from '../../src/index.js';

import { ArrayUtility } from '../../src/utils/array.js';
import { DataStream } from '../../src/utils/data-stream.js';
import { Dwn } from '../../src/dwn.js';
import { DwnErrorCode } from '../../src/core/dwn-error.js';
import { Encoder } from '../../src/utils/encoder.js';
import { getRuleSetAtPath } from '../../src/utils/modules.js';
import { Jws } from '../../src/utils/jws.js';
import { KeyDerivationScheme } from '../../src/utils/hd-key.js';
import { ModuleAuthorization } from '../../src/core/module-authorization.js';
import { PermissionConditionPublication } from '../../src/types/permission-types.js';
import { Records } from '../../src/utils/records.js';
import { RecordsDelete } from '../../src/interfaces/records-delete.js';
import { RecordsRead } from '../../src/interfaces/records-read.js';
import { RecordsWrite } from '../../src/interfaces/records-write.js';
import { StoreValidationStateReader } from '../../src/core/validation-state-reader.js';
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
  grantModulePathWriteAccess,
  installEncryptedModule,
  processControlWrite,
} from '../utils/encryption-control-test-utils.js';
import { DidKey, UniversalResolver } from '@enbox/dids';
import { DwnInterfaceName, DwnMethodName } from '../../src/index.js';
import { parentRecordPrunedFromReply, replicationApplyResultFromReply } from '../../src/core/replication-apply.js';

const MODULE_URI = 'https://example.com/modules/public-audience-notebook';

function notesdNotebookDefinition(): ModuleDefinition {
  return {
    module    : MODULE_URI,
    published : true,
    types     : {
      notebook    : { dataFormats: ['application/json'], encryptionRequired: true },
      admin       : { dataFormats: ['application/json'] },
      editor      : { dataFormats: ['application/json'] },
      viewer      : { dataFormats: ['application/json'] },
      page        : { dataFormats: ['application/json'], encryptionRequired: true },
      delta       : { dataFormats: ['application/octet-stream'], encryptionRequired: true },
      attachment  : { dataFormats: ['application/octet-stream'], encryptionRequired: true },
      privateNote : { dataFormats: ['text/plain'], encryptionRequired: true },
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
  definition: ModuleDefinition;
  notebookId: string;
  pageKeyId: string;
  pagePublicKey: PublicKeyJwk;
  deltaPublicKey: PublicKeyJwk;
  attachmentPublicKey: PublicKeyJwk;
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
  recordId: string;
  write: RecordsWrite;
};

export function testPublicAudience(): void {
  describe('Public Audience ($publicAudience)', () => {
    let didResolver: DidResolver;
    let messageStore: MessageStore;
    let dataStore: DataStore;
    let resumableTaskStore: ResumableTaskStore;
    let eventLog: EventLog;
    let dwn: Dwn;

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

    async function setupNotebook(alice: Persona, roles?: { admin?: Persona; editor?: Persona; viewer?: Persona }): Promise<NotebookContext> {
      const definition = await installEncryptedModule(dwn, alice, notesdNotebookDefinition());

      const notebookPublicKey = getRuleSetAtPath('notebook', definition.structure)!.$keyAgreement!.publicKeyJwk;
      const pagePublicKey = getRuleSetAtPath('notebook/page', definition.structure)!.$keyAgreement!.publicKeyJwk;
      const deltaPublicKey = getRuleSetAtPath('notebook/page/delta', definition.structure)!.$keyAgreement!.publicKeyJwk;
      const attachmentPublicKey = getRuleSetAtPath('notebook/page/attachment', definition.structure)!.$keyAgreement!.publicKeyJwk;
      const privateNotePublicKey = getRuleSetAtPath('notebook/page/privateNote', definition.structure)!.$keyAgreement!.publicKeyJwk;

      // Create the encrypted notebook first with role audiences seeded on the notebook context.
      const notebookPlaintext = Encoder.objectToBytes({ title: 'Team Notebook' });
      const nbCek = TestDataGenerator.randomBytes(32);
      const nbIv = TestDataGenerator.randomBytes(16);
      const nbCiphertext = await Encryption.encrypt(ContentEncryptionAlgorithm.A256CTR, nbCek, nbIv, notebookPlaintext);
      const nbDescriptor = await RecordsWrite.createDescriptor({
        data       : nbCiphertext,
        dataFormat : 'application/json',
        module     : MODULE_URI,
        modulePath : 'notebook',
      });
      const notebookId = await RecordsWrite.getEntryId(alice.did, nbDescriptor);

      const rolePaths = ['notebook/admin', 'notebook/editor', 'notebook/viewer'];
      const roleAudiences: RoleAudienceInfo[] = [];
      for (const rolePath of rolePaths) {
        const audienceWrite = await createAudienceControlWrite({
          author      : alice,
          contextId   : notebookId,
          module      : MODULE_URI,
          rolePath,
          roleRuleSet : getRuleSetAtPath(rolePath, definition.structure)!,
        });
        await processControlWrite(dwn, alice.did, audienceWrite);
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
      expect(notebookWrite.message.recordId).toBe(notebookId);
      expect((await dwn.processMessage(alice.did, notebookWrite.message, {
        dataStream: DataStream.fromBytes(nbCiphertext),
      })).status.code).toBe(202);

      // Assign optional role records.
      const roleAssignments: [string, Persona | undefined][] = [
        ['notebook/admin', roles?.admin],
        ['notebook/editor', roles?.editor],
        ['notebook/viewer', roles?.viewer],
      ];
      for (const [rolePath, recipient] of roleAssignments) {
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
        expect((await dwn.processMessage(alice.did, roleWrite.message, {
          dataStream: DataStream.fromBytes(roleData),
        })).status.code).toBe(202);
      }

      return {
        attachmentPublicKey,
        definition,
        deltaPublicKey,
        notebookId,
        pageKeyId: await Encryption.getKeyId(pagePublicKey),
        pagePublicKey,
        privateNotePublicKey,
        roleAudiences,
      };
    }

    async function buildPageWrite(input: {
      alice: Persona;
      ctx: NotebookContext;
      plaintext: Uint8Array;
      signer?: Persona;
      delegatedGrant?: RecordsWriteMessage & { encodedData: string };
      permissionGrantId?: string;
      omitPublicAudience?: boolean;
      overrideSealKeyId?: string;
      extraPublicAudienceEntry?: boolean;
    }): Promise<PageFixture> {
      const cek = TestDataGenerator.randomBytes(32);
      const iv = TestDataGenerator.randomBytes(16);
      const ciphertext = await Encryption.encrypt(ContentEncryptionAlgorithm.A256CTR, cek, iv, input.plaintext);
      const authorDid = input.delegatedGrant === undefined
        ? (input.signer ?? input.alice).did
        : input.alice.did;

      const descriptor = await RecordsWrite.createDescriptor({
        data              : ciphertext,
        dataFormat        : 'application/json',
        module            : MODULE_URI,
        modulePath        : 'notebook/page',
        parentContextId   : input.ctx.notebookId,
        permissionGrantId : input.permissionGrantId,
      });
      const recordId = await RecordsWrite.getEntryId(authorDid, descriptor);
      const contextId = `${input.ctx.notebookId}/${recordId}`;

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
          keyId            : input.overrideSealKeyId ?? input.ctx.pageKeyId,
          module           : MODULE_URI,
          publicKey        : input.ctx.pagePublicKey,
          rootContextId    : contextId,
          rootPath         : 'notebook/page',
        },
      });
      const bundle: PublicAudienceBundle = {
        keyId        : audienceKeyId,
        publicKeyJwk : audiencePublicKey,
        sealedPrivateKey,
      };

      const keyEncryptionInputs: X25519KeyEncryptionInput[] = [
        {
          algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
          derivationScheme : KeyDerivationScheme.ModulePath,
          keyId            : input.ctx.pageKeyId,
          publicKey        : input.ctx.pagePublicKey,
        },
        ...roleAudienceKeyInputs(input.ctx.roleAudiences),
      ];
      if (input.extraPublicAudienceEntry === true) {
        keyEncryptionInputs.push({
          algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
          derivationScheme : PUBLIC_AUDIENCE_DERIVATION_SCHEME,
          keyId            : audienceKeyId,
          module           : MODULE_URI,
          publicKey        : audiencePublicKey,
          rootContextId    : contextId,
          rootPath         : 'notebook/page',
        });
      }

      const write = await RecordsWrite.create({
        data              : ciphertext,
        dataFormat        : 'application/json',
        dateCreated       : descriptor.dateCreated,
        delegatedGrant    : input.delegatedGrant,
        messageTimestamp  : descriptor.messageTimestamp,
        module            : MODULE_URI,
        modulePath        : 'notebook/page',
        parentContextId   : input.ctx.notebookId,
        permissionGrantId : input.permissionGrantId,
        signer            : Jws.createSigner(input.signer ?? input.alice),
        encryptionInput   : {
          initializationVector : iv,
          key                  : cek,
          keyEncryptionInputs,
          ...(input.omitPublicAudience === true ? {} : { publicAudience: bundle }),
        },
      });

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
        recordId,
        write,
      };
    }

    async function buildMemberWrite(input: {
      author: Persona;
      ctx: NotebookContext;
      page: PageFixture;
      modulePath: 'notebook/page/delta' | 'notebook/page/attachment';
      moduleRole?: string;
      plaintext: Uint8Array;
      squash?: true;
      published?: boolean;
      publicAudienceOverrides?: {
        omit?: boolean;
        extraForPage?: PageFixture;
        rootContextId?: string;
        rootPath?: string;
        module?: string;
        keyId?: string;
        publicKey?: PublicKeyJwk;
      };
      attachPublicAudienceBundle?: PublicAudienceBundle;
    }): Promise<{ cek: Uint8Array; ciphertext: Uint8Array; write: RecordsWrite }> {
      const cek = TestDataGenerator.randomBytes(32);
      const iv = TestDataGenerator.randomBytes(16);
      const ciphertext = await Encryption.encrypt(ContentEncryptionAlgorithm.A256CTR, cek, iv, input.plaintext);
      const pathPublicKey = input.modulePath === 'notebook/page/delta'
        ? input.ctx.deltaPublicKey
        : input.ctx.attachmentPublicKey;

      const overrides = input.publicAudienceOverrides ?? {};
      const keyEncryptionInputs: X25519KeyEncryptionInput[] = [
        {
          algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
          derivationScheme : KeyDerivationScheme.ModulePath,
          keyId            : await Encryption.getKeyId(pathPublicKey),
          publicKey        : pathPublicKey,
        },
        ...roleAudienceKeyInputs(input.ctx.roleAudiences),
      ];
      if (overrides.omit !== true) {
        keyEncryptionInputs.push({
          algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
          derivationScheme : PUBLIC_AUDIENCE_DERIVATION_SCHEME,
          keyId            : overrides.keyId ?? input.page.audienceKeyId,
          module           : overrides.module ?? MODULE_URI,
          publicKey        : overrides.publicKey ?? input.page.audiencePublicKey,
          rootContextId    : overrides.rootContextId ?? input.page.contextId,
          rootPath         : overrides.rootPath ?? 'notebook/page',
        });
      }
      if (overrides.extraForPage !== undefined) {
        keyEncryptionInputs.push({
          algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
          derivationScheme : PUBLIC_AUDIENCE_DERIVATION_SCHEME,
          keyId            : overrides.extraForPage.audienceKeyId,
          module           : MODULE_URI,
          publicKey        : overrides.extraForPage.audiencePublicKey,
          rootContextId    : overrides.extraForPage.contextId,
          rootPath         : 'notebook/page',
        });
      }

      const write = await RecordsWrite.create({
        data            : ciphertext,
        dataFormat      : 'application/octet-stream',
        module          : MODULE_URI,
        modulePath      : input.modulePath,
        moduleRole      : input.moduleRole,
        parentContextId : input.page.contextId,
        published       : input.published,
        signer          : Jws.createSigner(input.author),
        squash          : input.squash,
        encryptionInput : {
          initializationVector : iv,
          key                  : cek,
          keyEncryptionInputs,
          ...(input.published === true ? { disclosedCek: Encoder.bytesToBase64Url(cek) } : {}),
          ...(input.attachPublicAudienceBundle === undefined ? {} : { publicAudience: input.attachPublicAudienceBundle }),
        },
      });

      return { cek, ciphertext, write };
    }

    it('should round-trip a Notesd-shaped private page, immutable squash delta, and attachment through publish, withdraw, and data update', async () => {
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const editor = await TestDataGenerator.generateDidKeyPersona();
      const admin = await TestDataGenerator.generateDidKeyPersona();
      const ctx = await setupNotebook(alice, { admin, editor });

      // 1. Alice creates a private page carrying encryption.publicAudience.
      const pagePlaintextV1 = Encoder.objectToBytes({ title: 'Live Architecture Doc' });
      const page = await buildPageWrite({ alice, ctx, plaintext: pagePlaintextV1 });
      expect((await dwn.processMessage(alice.did, page.write.message, {
        dataStream: DataStream.fromBytes(page.ciphertext),
      })).status.code).toBe(202);

      // Private page is unreadable anonymously.
      const anonReadPrivate = await RecordsRead.create({ filter: { recordId: page.recordId } });
      expect((await dwn.processMessage(alice.did, anonReadPrivate.message)).status.code).toBe(401);

      // Verify Alice can unseal the page's sealedPrivateKey using her derived notebook/page private key.
      const pagePrivateKeyBytes = await Records.derivePrivateKey(
        {
          derivationPath    : [],
          derivationScheme  : KeyDerivationScheme.ModulePath,
          derivedPrivateKey : alice.encryptionKeyPair.privateJwk,
          rootKeyId         : alice.keyId,
        },
        [KeyDerivationScheme.ModulePath, MODULE_URI, 'notebook', 'page'],
      );
      const pagePrivateKeyJwk = await X25519.bytesToPrivateKey({ privateKeyBytes: pagePrivateKeyBytes });
      const unsealedAudienceKeyBytes = await Encryption.unwrapPublicAudienceSeal({
        audienceKeyId       : page.audienceKeyId,
        module              : MODULE_URI,
        recipientPrivateKey : pagePrivateKeyJwk,
        rootContextId       : page.contextId,
        rootPath            : 'notebook/page',
        seal                : page.bundle.sealedPrivateKey,
      });
      expect(ArrayUtility.byteArraysEqual(unsealedAudienceKeyBytes, page.audiencePrivateKeyBytes)).toBe(true);

      // 2. Editor writes an immutable delta and an immutable attachment while the page is still private.
      const deltaV1Plaintext = Encoder.stringToBytes('crdt-frame-1');
      const deltaV1 = await buildMemberWrite({
        author     : editor,
        ctx,
        modulePath : 'notebook/page/delta',
        moduleRole : 'notebook/editor',
        page,
        plaintext  : deltaV1Plaintext,
      });
      expect((await dwn.processMessage(alice.did, deltaV1.write.message, {
        dataStream: DataStream.fromBytes(deltaV1.ciphertext),
      })).status.code).toBe(202);

      const attachmentPlaintext = Encoder.stringToBytes('png-binary-payload');
      const attachment = await buildMemberWrite({
        author     : editor,
        ctx,
        modulePath : 'notebook/page/attachment',
        moduleRole : 'notebook/editor',
        page,
        plaintext  : attachmentPlaintext,
      });
      expect((await dwn.processMessage(alice.did, attachment.write.message, {
        dataStream: DataStream.fromBytes(attachment.ciphertext),
      })).status.code).toBe(202);

      // 3. Admin writes a $squash: true delta snapshot (atomically compacting deltaV1).
      await Time.minimalSleep();
      const deltaSquashPlaintext = Encoder.stringToBytes('crdt-snapshot-merged');
      const deltaSquash = await buildMemberWrite({
        author     : admin,
        ctx,
        modulePath : 'notebook/page/delta',
        moduleRole : 'notebook/admin',
        page,
        plaintext  : deltaSquashPlaintext,
        squash     : true,
      });
      expect((await dwn.processMessage(alice.did, deltaSquash.write.message, {
        dataStream: DataStream.fromBytes(deltaSquash.ciphertext),
      })).status.code).toBe(202);

      // 4. Unlisted sibling (privateNote) requires NO publicAudience wrap and is admitted normally.
      const privateNoteBytes = Encoder.stringToBytes('internal editor note');
      const pnCek = TestDataGenerator.randomBytes(32);
      const pnIv = TestDataGenerator.randomBytes(16);
      const pnCiphertext = await Encryption.encrypt(ContentEncryptionAlgorithm.A256CTR, pnCek, pnIv, privateNoteBytes);
      const privateNoteWrite = await RecordsWrite.create({
        data            : pnCiphertext,
        dataFormat      : 'text/plain',
        module          : MODULE_URI,
        modulePath      : 'notebook/page/privateNote',
        moduleRole      : 'notebook/editor',
        parentContextId : page.contextId,
        signer          : Jws.createSigner(editor),
        encryptionInput : {
          initializationVector : pnIv,
          key                  : pnCek,
          keyEncryptionInputs  : [
            {
              algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
              derivationScheme : KeyDerivationScheme.ModulePath,
              keyId            : await Encryption.getKeyId(ctx.privateNotePublicKey),
              publicKey        : ctx.privateNotePublicKey,
            },
            {
              algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
              derivationScheme : ROLE_AUDIENCE_DERIVATION_SCHEME,
              keyId            : ctx.roleAudiences[1].keyId,
              module           : MODULE_URI,
              publicKey        : ctx.roleAudiences[1].publicKey,
              rolePath         : 'notebook/editor',
            },
          ],
        },
      });
      expect((await dwn.processMessage(alice.did, privateNoteWrite.message, {
        dataStream: DataStream.fromBytes(pnCiphertext),
      })).status.code).toBe(202);

      // 5. Alice publishes the page in ONE metadata-only update (zero child writes, zero data re-upload).
      await Time.minimalSleep();
      const publishWrite = await RecordsWrite.createFrom({
        recordsWriteMessage : page.write.message,
        published           : true,
        encryption          : {
          ...page.write.message.encryption!,
          disclosedCek         : Encoder.bytesToBase64Url(page.cek),
          disclosedAudienceKey : Encoder.bytesToBase64Url(unsealedAudienceKeyBytes),
        },
        signer: Jws.createSigner(alice),
      });
      expect((await dwn.processMessage(alice.did, publishWrite.message)).status.code).toBe(202);

      // Anonymous read of published page returns ciphertext + disclosedCek + disclosedAudienceKey.
      const anonReadPublished = await RecordsRead.create({ filter: { recordId: page.recordId } });
      const readPublishedReply = await dwn.processMessage(alice.did, anonReadPublished.message);
      expect(readPublishedReply.status.code).toBe(200);
      const publishedPageMessage = readPublishedReply.entry!.recordsWrite!;
      const recoveredPagePlaintext = await DataStream.toBytes(
        await Records.decryptPublic(publishedPageMessage, readPublishedReply.entry!.data!)
      );
      expect(ArrayUtility.byteArraysEqual(recoveredPagePlaintext, pagePlaintextV1)).toBe(true);

      const disclosedAudienceBytes = Records.getDisclosedAudienceKeyBytes(publishedPageMessage)!;
      expect(ArrayUtility.byteArraysEqual(disclosedAudienceBytes, page.audiencePrivateKeyBytes)).toBe(true);

      // Decrypt both the squashed delta (via raw 32 bytes) and attachment (via X25519 PrivateKeyJwk).
      const recoveredDelta = await DataStream.toBytes(await Records.decryptWithPublicAudience(
        deltaSquash.write.message,
        DataStream.fromBytes(deltaSquash.ciphertext),
        disclosedAudienceBytes,
      ));
      expect(ArrayUtility.byteArraysEqual(recoveredDelta, deltaSquashPlaintext)).toBe(true);

      const disclosedAudienceJwk = await X25519.bytesToPrivateKey({ privateKeyBytes: disclosedAudienceBytes }) as PrivateKeyJwk;
      const recoveredAttachment = await DataStream.toBytes(await Records.decryptWithPublicAudience(
        attachment.write.message,
        DataStream.fromBytes(attachment.ciphertext),
        disclosedAudienceJwk,
      ));
      expect(ArrayUtility.byteArraysEqual(recoveredAttachment, attachmentPlaintext)).toBe(true);

      // 6. Alice withdraws the page in ONE metadata-only update (createFrom auto-strips BOTH disclosures while preserving publicAudience).
      await Time.minimalSleep();
      const withdrawWrite = await RecordsWrite.createFrom({
        recordsWriteMessage : publishWrite.message,
        published           : false,
        signer              : Jws.createSigner(alice),
      });
      expect(withdrawWrite.message.encryption!.disclosedCek).toBeUndefined();
      expect(withdrawWrite.message.encryption!.disclosedAudienceKey).toBeUndefined();
      expect(withdrawWrite.message.encryption!.publicAudience).toEqual(page.bundle);
      expect((await dwn.processMessage(alice.did, withdrawWrite.message)).status.code).toBe(202);

      const anonReadWithdrawn = await RecordsRead.create({ filter: { recordId: page.recordId } });
      expect((await dwn.processMessage(alice.did, anonReadWithdrawn.message)).status.code).toBe(401);

      // 7. Replacement-data update while published mints fresh CEK/IV/disclosedCek while preserving immutable publicAudience + disclosedAudienceKey.
      await Time.minimalSleep();
      const pagePlaintextV2 = Encoder.objectToBytes({ title: 'Live Architecture Doc v2' });
      const newCek = TestDataGenerator.randomBytes(32);
      const newIv = TestDataGenerator.randomBytes(16);
      const newCiphertext = await Encryption.encrypt(ContentEncryptionAlgorithm.A256CTR, newCek, newIv, pagePlaintextV2);
      const replacementWrite = await RecordsWrite.createFrom({
        recordsWriteMessage : withdrawWrite.message,
        data                : newCiphertext,
        published           : true,
        signer              : Jws.createSigner(alice),
        encryptionInput     : {
          disclosedAudienceKey : Encoder.bytesToBase64Url(unsealedAudienceKeyBytes),
          disclosedCek         : Encoder.bytesToBase64Url(newCek),
          initializationVector : newIv,
          key                  : newCek,
          publicAudience       : page.bundle,
          keyEncryptionInputs  : [
            {
              algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
              derivationScheme : KeyDerivationScheme.ModulePath,
              keyId            : ctx.pageKeyId,
              publicKey        : ctx.pagePublicKey,
            },
            ...roleAudienceKeyInputs(ctx.roleAudiences),
          ],
        },
      });
      expect((await dwn.processMessage(alice.did, replacementWrite.message, {
        dataStream: DataStream.fromBytes(newCiphertext),
      })).status.code).toBe(202);

      const anonReadV2 = await RecordsRead.create({ filter: { recordId: page.recordId } });
      const readV2Reply = await dwn.processMessage(alice.did, anonReadV2.message);
      expect(readV2Reply.status.code).toBe(200);
      const recoveredV2 = await DataStream.toBytes(
        await Records.decryptPublic(readV2Reply.entry!.recordsWrite!, readV2Reply.entry!.data!)
      );
      expect(ArrayUtility.byteArraysEqual(recoveredV2, pagePlaintextV2)).toBe(true);
    });

    it('should authorize tenant author-delegates on $publicAudience root and enforce publication conditions', async () => {
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const delegate = await TestDataGenerator.generateDidKeyPersona();
      const noPublishDelegate = await TestDataGenerator.generateDidKeyPersona();
      const ctx = await setupNotebook(alice);

      const allowGrant = await TestDataGenerator.generateGrantCreate({
        author    : alice,
        delegated : true,
        grantedTo : delegate,
        scope     : {
          interface  : DwnInterfaceName.Records,
          method     : DwnMethodName.Write,
          module     : MODULE_URI,
          modulePath : 'notebook/page',
        },
      });
      expect((await dwn.processMessage(alice.did, allowGrant.message, { dataStream: allowGrant.dataStream })).status.code).toBe(202);

      const prohibitedGrant = await TestDataGenerator.generateGrantCreate({
        author     : alice,
        conditions : { publication: PermissionConditionPublication.Prohibited },
        delegated  : true,
        grantedTo  : noPublishDelegate,
        scope      : {
          interface  : DwnInterfaceName.Records,
          method     : DwnMethodName.Write,
          module     : MODULE_URI,
          modulePath : 'notebook/page',
        },
      });
      expect((await dwn.processMessage(alice.did, prohibitedGrant.message, { dataStream: prohibitedGrant.dataStream })).status.code).toBe(202);

      // Authorized delegate creates and publishes the page as tenant's logical author.
      const page = await buildPageWrite({
        alice,
        ctx,
        delegatedGrant : allowGrant.dataEncodedMessage,
        plaintext      : Encoder.objectToBytes({ title: 'Delegated Page' }),
        signer         : delegate,
      });
      expect((await dwn.processMessage(alice.did, page.write.message, {
        dataStream: DataStream.fromBytes(page.ciphertext),
      })).status.code).toBe(202);

      // Publication-prohibited delegate cannot publish the page.
      await Time.minimalSleep();
      const prohibitedPublish = await RecordsWrite.createFrom({
        delegatedGrant      : prohibitedGrant.dataEncodedMessage,
        recordsWriteMessage : page.write.message,
        published           : true,
        encryption          : {
          ...page.write.message.encryption!,
          disclosedCek         : Encoder.bytesToBase64Url(page.cek),
          disclosedAudienceKey : Encoder.bytesToBase64Url(page.audiencePrivateKeyBytes),
        },
        signer: Jws.createSigner(noPublishDelegate),
      });
      const prohibitedReply = await dwn.processMessage(alice.did, prohibitedPublish.message);
      expect(prohibitedReply.status.code).toBe(401);
      expect(prohibitedReply.status.detail).toContain(DwnErrorCode.RecordsGrantAuthorizationConditionPublicationProhibited);

      // Authorized delegate publishes and withdraws cleanly.
      await Time.minimalSleep();
      const allowedPublish = await RecordsWrite.createFrom({
        delegatedGrant      : allowGrant.dataEncodedMessage,
        recordsWriteMessage : page.write.message,
        published           : true,
        encryption          : {
          ...page.write.message.encryption!,
          disclosedCek         : Encoder.bytesToBase64Url(page.cek),
          disclosedAudienceKey : Encoder.bytesToBase64Url(page.audiencePrivateKeyBytes),
        },
        signer: Jws.createSigner(delegate),
      });
      expect((await dwn.processMessage(alice.did, allowedPublish.message)).status.code).toBe(202);

      await Time.minimalSleep();
      const allowedWithdraw = await RecordsWrite.createFrom({
        delegatedGrant      : allowGrant.dataEncodedMessage,
        recordsWriteMessage : allowedPublish.message,
        published           : false,
        signer              : Jws.createSigner(delegate),
      });
      expect((await dwn.processMessage(alice.did, allowedWithdraw.message)).status.code).toBe(202);
    });

    it('should reject non-owner writes on a $publicAudience root including ownerSignature, ownerDelegatedGrant, and direct grant', async () => {
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const bob = await TestDataGenerator.generateDidKeyPersona();
      const ownerDelegate = await TestDataGenerator.generateDidKeyPersona();
      const ctx = await setupNotebook(alice, { admin: bob });

      const directGrantId = await grantModulePathWriteAccess({
        dwn,
        grantee    : bob,
        module     : MODULE_URI,
        modulePath : 'notebook/page',
        tenant     : alice,
      });

      const ownerDelegatedGrant = await TestDataGenerator.generateGrantCreate({
        author    : alice,
        delegated : true,
        grantedTo : ownerDelegate,
        scope     : {
          interface  : DwnInterfaceName.Records,
          method     : DwnMethodName.Write,
          module     : MODULE_URI,
          modulePath : 'notebook/page',
        },
      });
      expect((await dwn.processMessage(
        alice.did, ownerDelegatedGrant.message, { dataStream: ownerDelegatedGrant.dataStream }
      )).status.code).toBe(202);

      // 1. Direct non-owner create.
      const bobDirect = await buildPageWrite({ alice, ctx, plaintext: Encoder.objectToBytes({ title: 'Bob' }), signer: bob });
      const bobDirectReply = await dwn.processMessage(alice.did, bobDirect.write.message, {
        dataStream: DataStream.fromBytes(bobDirect.ciphertext),
      });
      expect(bobDirectReply.status.code).toBe(401);
      expect(bobDirectReply.status.detail).toContain(DwnErrorCode.ModuleAuthorizationPublicAudienceRootAuthorNotTenant);

      // 2. Non-owner with direct (non-delegated) permissionGrantId.
      const bobGranted = await buildPageWrite({
        alice,
        ctx,
        permissionGrantId : directGrantId,
        plaintext         : Encoder.objectToBytes({ title: 'Bob Granted' }),
        signer            : bob,
      });
      const bobGrantedReply = await dwn.processMessage(alice.did, bobGranted.write.message, {
        dataStream: DataStream.fromBytes(bobGranted.ciphertext),
      });
      expect(bobGrantedReply.status.code).toBe(401);
      expect(bobGrantedReply.status.detail).toContain(DwnErrorCode.ModuleAuthorizationPublicAudienceRootAuthorNotTenant);

      // 3. Non-owner write with tenant ownerSignature (ownerSignature alone is insufficient!).
      const bobOwnerSigned = await buildPageWrite({ alice, ctx, plaintext: Encoder.objectToBytes({ title: 'Owner Retained' }), signer: bob });
      await bobOwnerSigned.write.signAsOwner(Jws.createSigner(alice));
      const bobOwnerSignedReply = await dwn.processMessage(alice.did, bobOwnerSigned.write.message, {
        dataStream: DataStream.fromBytes(bobOwnerSigned.ciphertext),
      });
      expect(bobOwnerSignedReply.status.code).toBe(401);
      expect(bobOwnerSignedReply.status.detail).toContain(DwnErrorCode.ModuleAuthorizationPublicAudienceRootAuthorNotTenant);

      // 4. Non-owner write with tenant ownerDelegatedGrant.
      const bobOwnerDelegated = await buildPageWrite({ alice, ctx, plaintext: Encoder.objectToBytes({ title: 'Owner Del' }), signer: bob });
      await bobOwnerDelegated.write.signAsOwnerDelegate(Jws.createSigner(ownerDelegate), ownerDelegatedGrant.dataEncodedMessage);
      const bobOwnerDelegatedReply = await dwn.processMessage(alice.did, bobOwnerDelegated.write.message, {
        dataStream: DataStream.fromBytes(bobOwnerDelegated.ciphertext),
      });
      expect(bobOwnerDelegatedReply.status.code).toBe(401);
      expect(bobOwnerDelegatedReply.status.detail).toContain(DwnErrorCode.ModuleAuthorizationPublicAudienceRootAuthorNotTenant);
    });

    it('should reject missing, duplicate, wrong-page, key-substituted, and unexpected publicAudience fields at admission', async () => {
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const editor = await TestDataGenerator.generateDidKeyPersona();
      const ctx = await setupNotebook(alice, { editor });

      // Root missing encryption.publicAudience -> 400.
      const missingBundlePage = await buildPageWrite({
        alice,
        ctx,
        omitPublicAudience : true,
        plaintext          : Encoder.objectToBytes({ title: 'No Bundle' }),
      });
      const missingBundleReply = await dwn.processMessage(alice.did, missingBundlePage.write.message, {
        dataStream: DataStream.fromBytes(missingBundlePage.ciphertext),
      });
      expect(missingBundleReply.status.code).toBe(400);
      expect(missingBundleReply.status.detail).toContain(DwnErrorCode.ModuleAuthorizationEncryptionPublicAudienceMissing);

      // Root with wrong sealedPrivateKey.keyId -> 400.
      const wrongSealPage = await buildPageWrite({
        alice,
        ctx,
        overrideSealKeyId : await Encryption.getKeyId(ctx.deltaPublicKey),
        plaintext         : Encoder.objectToBytes({ title: 'Wrong Seal' }),
      });
      const wrongSealReply = await dwn.processMessage(alice.did, wrongSealPage.write.message, {
        dataStream: DataStream.fromBytes(wrongSealPage.ciphertext),
      });
      expect(wrongSealReply.status.code).toBe(400);
      expect(wrongSealReply.status.detail).toContain(DwnErrorCode.ModuleAuthorizationEncryptionPublicAudienceSealKeyIdMismatch);

      // Root carrying a publicAudience entry in keyEncryption -> 400.
      const rootWithEntryPage = await buildPageWrite({
        alice,
        ctx,
        extraPublicAudienceEntry : true,
        plaintext                : Encoder.objectToBytes({ title: 'Extra Wrap' }),
      });
      const rootWithEntryReply = await dwn.processMessage(alice.did, rootWithEntryPage.write.message, {
        dataStream: DataStream.fromBytes(rootWithEntryPage.ciphertext),
      });
      expect(rootWithEntryReply.status.code).toBe(400);
      expect(rootWithEntryReply.status.detail).toContain(DwnErrorCode.ModuleAuthorizationEncryptionPublicAudienceEntryNotAllowed);

      // Create two valid pages A and B.
      const pageA = await buildPageWrite({ alice, ctx, plaintext: Encoder.objectToBytes({ title: 'Page A' }) });
      const pageB = await buildPageWrite({ alice, ctx, plaintext: Encoder.objectToBytes({ title: 'Page B' }) });
      expect((await dwn.processMessage(
        alice.did, pageA.write.message, { dataStream: DataStream.fromBytes(pageA.ciphertext) }
      )).status.code).toBe(202);
      expect((await dwn.processMessage(
        alice.did, pageB.write.message, { dataStream: DataStream.fromBytes(pageB.ciphertext) }
      )).status.code).toBe(202);

      // Listed member missing publicAudience wrap -> 400.
      const missingWrap = await buildMemberWrite({
        author                  : editor,
        ctx,
        modulePath              : 'notebook/page/delta',
        moduleRole              : 'notebook/editor',
        page                    : pageA,
        plaintext               : Encoder.stringToBytes('missing wrap'),
        publicAudienceOverrides : { omit: true },
      });
      const missingWrapReply = await dwn.processMessage(alice.did, missingWrap.write.message, {
        dataStream: DataStream.fromBytes(missingWrap.ciphertext),
      });
      expect(missingWrapReply.status.code).toBe(400);
      expect(missingWrapReply.status.detail).toContain(DwnErrorCode.ModuleAuthorizationEncryptionPublicAudienceEntryMissing);

      // Listed member with two publicAudience wraps (page A + page B) -> 400.
      const duplicateWrap = await buildMemberWrite({
        author                  : editor,
        ctx,
        modulePath              : 'notebook/page/delta',
        moduleRole              : 'notebook/editor',
        page                    : pageA,
        plaintext               : Encoder.stringToBytes('extra wrap'),
        publicAudienceOverrides : { extraForPage: pageB },
      });
      const duplicateWrapReply = await dwn.processMessage(alice.did, duplicateWrap.write.message, {
        dataStream: DataStream.fromBytes(duplicateWrap.ciphertext),
      });
      expect(duplicateWrapReply.status.code).toBe(400);
      expect(duplicateWrapReply.status.detail).toContain(DwnErrorCode.ModuleAuthorizationEncryptionPublicAudienceEntryInvalid);

      // Listed member carrying page B's rootContextId on a child of page A -> 400.
      const wrongPageWrap = await buildMemberWrite({
        author                  : editor,
        ctx,
        modulePath              : 'notebook/page/delta',
        moduleRole              : 'notebook/editor',
        page                    : pageA,
        plaintext               : Encoder.stringToBytes('wrong page'),
        publicAudienceOverrides : {
          keyId         : pageB.audienceKeyId,
          publicKey     : pageB.audiencePublicKey,
          rootContextId : pageB.contextId,
        },
      });
      const wrongPageReply = await dwn.processMessage(alice.did, wrongPageWrap.write.message, {
        dataStream: DataStream.fromBytes(wrongPageWrap.ciphertext),
      });
      expect(wrongPageReply.status.code).toBe(400);
      expect(wrongPageReply.status.detail).toContain(DwnErrorCode.ModuleAuthorizationEncryptionPublicAudienceEntryInvalid);

      // Key substitution: page A's (module, rootPath, rootContextId) tuple but page B's keyId -> 400!
      const substitutedKeyWrap = await buildMemberWrite({
        author                  : editor,
        ctx,
        modulePath              : 'notebook/page/delta',
        moduleRole              : 'notebook/editor',
        page                    : pageA,
        plaintext               : Encoder.stringToBytes('substituted key'),
        publicAudienceOverrides : {
          keyId     : pageB.audienceKeyId,
          publicKey : pageB.audiencePublicKey,
        },
      });
      const substitutedKeyReply = await dwn.processMessage(alice.did, substitutedKeyWrap.write.message, {
        dataStream: DataStream.fromBytes(substitutedKeyWrap.ciphertext),
      });
      expect(substitutedKeyReply.status.code).toBe(400);
      expect(substitutedKeyReply.status.detail).toContain(DwnErrorCode.ModuleAuthorizationEncryptionPublicAudienceKeyIdMismatch);

      // Listed member with published: true -> 400.
      const publishedMember = await buildMemberWrite({
        author     : alice,
        ctx,
        modulePath : 'notebook/page/delta',
        page       : pageA,
        plaintext  : Encoder.stringToBytes('no direct publish'),
        published  : true,
      });
      const publishedMemberReply = await dwn.processMessage(alice.did, publishedMember.write.message, {
        dataStream: DataStream.fromBytes(publishedMember.ciphertext),
      });
      expect(publishedMemberReply.status.code).toBe(400);
      expect(publishedMemberReply.status.detail).toContain(DwnErrorCode.ModuleAuthorizationEncryptedPublishNotAllowed);

      // Listed member with encryption.publicAudience -> 400.
      const memberWithBundle = await buildMemberWrite({
        attachPublicAudienceBundle : pageA.bundle,
        author                     : editor,
        ctx,
        modulePath                 : 'notebook/page/delta',
        moduleRole                 : 'notebook/editor',
        page                       : pageA,
        plaintext                  : Encoder.stringToBytes('bundle not allowed'),
      });
      const memberWithBundleReply = await dwn.processMessage(alice.did, memberWithBundle.write.message, {
        dataStream: DataStream.fromBytes(memberWithBundle.ciphertext),
      });
      expect(memberWithBundleReply.status.code).toBe(400);
      expect(memberWithBundleReply.status.detail).toContain(DwnErrorCode.ModuleAuthorizationEncryptionPublicAudienceNotAllowed);

      // Unlisted sibling (privateNote) carrying encryption.publicAudience or a publicAudience wrap -> 400.
      const pnCek = TestDataGenerator.randomBytes(32);
      const pnIv = TestDataGenerator.randomBytes(16);
      const pnCipher = await Encryption.encrypt(ContentEncryptionAlgorithm.A256CTR, pnCek, pnIv, Encoder.stringToBytes('private'));
      const pnWithBundle = await RecordsWrite.create({
        data            : pnCipher,
        dataFormat      : 'text/plain',
        module          : MODULE_URI,
        modulePath      : 'notebook/page/privateNote',
        parentContextId : pageA.contextId,
        signer          : Jws.createSigner(alice),
        encryptionInput : {
          initializationVector : pnIv,
          key                  : pnCek,
          publicAudience       : pageA.bundle,
          keyEncryptionInputs  : [
            {
              algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
              derivationScheme : KeyDerivationScheme.ModulePath,
              keyId            : await Encryption.getKeyId(ctx.privateNotePublicKey),
              publicKey        : ctx.privateNotePublicKey,
            },
            {
              algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
              derivationScheme : ROLE_AUDIENCE_DERIVATION_SCHEME,
              keyId            : ctx.roleAudiences[1].keyId,
              module           : MODULE_URI,
              publicKey        : ctx.roleAudiences[1].publicKey,
              rolePath         : 'notebook/editor',
            },
          ],
        },
      });
      const pnBundleReply = await dwn.processMessage(alice.did, pnWithBundle.message, { dataStream: DataStream.fromBytes(pnCipher) });
      expect(pnBundleReply.status.code).toBe(400);
      expect(pnBundleReply.status.detail).toContain(DwnErrorCode.ModuleAuthorizationEncryptionPublicAudienceNotAllowed);

      const pnWithWrap = await RecordsWrite.create({
        data            : pnCipher,
        dataFormat      : 'text/plain',
        module          : MODULE_URI,
        modulePath      : 'notebook/page/privateNote',
        parentContextId : pageA.contextId,
        signer          : Jws.createSigner(alice),
        encryptionInput : {
          initializationVector : pnIv,
          key                  : pnCek,
          keyEncryptionInputs  : [
            {
              algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
              derivationScheme : KeyDerivationScheme.ModulePath,
              keyId            : await Encryption.getKeyId(ctx.privateNotePublicKey),
              publicKey        : ctx.privateNotePublicKey,
            },
            {
              algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
              derivationScheme : ROLE_AUDIENCE_DERIVATION_SCHEME,
              keyId            : ctx.roleAudiences[1].keyId,
              module           : MODULE_URI,
              publicKey        : ctx.roleAudiences[1].publicKey,
              rolePath         : 'notebook/editor',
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
      const pnWrapReply = await dwn.processMessage(alice.did, pnWithWrap.message, { dataStream: DataStream.fromBytes(pnCipher) });
      expect(pnWrapReply.status.code).toBe(400);
      expect(pnWrapReply.status.detail).toContain(DwnErrorCode.ModuleAuthorizationEncryptionPublicAudienceEntryNotAllowed);
    });

    it('should reject mutating encryption.publicAudience across updates and metadata-only tamper attempts', async () => {
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const ctx = await setupNotebook(alice);
      const page = await buildPageWrite({ alice, ctx, plaintext: Encoder.objectToBytes({ title: 'Immutable Bundle' }) });
      expect((await dwn.processMessage(alice.did, page.write.message, {
        dataStream: DataStream.fromBytes(page.ciphertext),
      })).status.code).toBe(202);

      // 1. Replacement-data update that re-seals the same audience key (mutating sealedPrivateKey) -> 400.
      await Time.minimalSleep();
      const resealedPrivateKey = await Encryption.wrapPublicAudienceSeal({
        privateKeyBytes : page.audiencePrivateKeyBytes,
        keyInput        : {
          algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
          audienceKeyId    : page.audienceKeyId,
          derivationScheme : PUBLIC_AUDIENCE_SEAL_DERIVATION_SCHEME,
          keyId            : ctx.pageKeyId,
          module           : MODULE_URI,
          publicKey        : ctx.pagePublicKey,
          rootContextId    : page.contextId,
          rootPath         : 'notebook/page',
        },
      });
      const newCek = TestDataGenerator.randomBytes(32);
      const newIv = TestDataGenerator.randomBytes(16);
      const newCiphertext = await Encryption.encrypt(ContentEncryptionAlgorithm.A256CTR, newCek, newIv, Encoder.objectToBytes({ title: 'V2' }));
      const mutatedBundleUpdate = await RecordsWrite.createFrom({
        recordsWriteMessage : page.write.message,
        data                : newCiphertext,
        signer              : Jws.createSigner(alice),
        encryptionInput     : {
          initializationVector : newIv,
          key                  : newCek,
          publicAudience       : { ...page.bundle, sealedPrivateKey: resealedPrivateKey },
          keyEncryptionInputs  : [
            {
              algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
              derivationScheme : KeyDerivationScheme.ModulePath,
              keyId            : ctx.pageKeyId,
              publicKey        : ctx.pagePublicKey,
            },
            ...roleAudienceKeyInputs(ctx.roleAudiences),
          ],
        },
      });
      const mutatedBundleReply = await dwn.processMessage(alice.did, mutatedBundleUpdate.message, {
        dataStream: DataStream.fromBytes(newCiphertext),
      });
      expect(mutatedBundleReply.status.code).toBe(400);
      expect(mutatedBundleReply.status.detail).toContain(DwnErrorCode.RecordsWriteImmutablePropertyChanged);

      // 2. Metadata-only publish tampering initializationVector -> 400.
      await Time.minimalSleep();
      const disclosedCek = Encoder.bytesToBase64Url(page.cek);
      const disclosedAudienceKey = Encoder.bytesToBase64Url(page.audiencePrivateKeyBytes);
      const tamperedIvPublish = await RecordsWrite.createFrom({
        recordsWriteMessage : page.write.message,
        published           : true,
        encryption          : {
          ...page.write.message.encryption!,
          disclosedAudienceKey,
          disclosedCek,
          initializationVector: Encoder.bytesToBase64Url(TestDataGenerator.randomBytes(16)),
        },
        signer: Jws.createSigner(alice),
      });
      const tamperedIvReply = await dwn.processMessage(alice.did, tamperedIvPublish.message);
      expect(tamperedIvReply.status.code).toBe(400);
      expect(tamperedIvReply.status.detail).toContain(DwnErrorCode.RecordsWriteEncryptionMetadataMutationNotAllowed);

      // 3. Legitimate publish, then metadata-only update mutating disclosedAudienceKey to a clamped-equivalent scalar -> 400!
      await Time.minimalSleep();
      const validPublish = await RecordsWrite.createFrom({
        recordsWriteMessage : page.write.message,
        published           : true,
        encryption          : {
          ...page.write.message.encryption!,
          disclosedAudienceKey,
          disclosedCek,
        },
        signer: Jws.createSigner(alice),
      });
      expect((await dwn.processMessage(alice.did, validPublish.message)).status.code).toBe(202);

      // Flipping bit 0 of byte 0 (masked out by RFC 7748 X25519 clamping) produces a distinct 32-byte
      // string that derives the exact same public key, yet must STILL be rejected on metadata-only update!
      await Time.minimalSleep();
      const clampedEquivalentBytes = new Uint8Array(page.audiencePrivateKeyBytes);
      clampedEquivalentBytes[0] ^= 0x01;
      const swappedAudienceKeyWrite = await RecordsWrite.createFrom({
        recordsWriteMessage : validPublish.message,
        published           : true,
        encryption          : {
          ...validPublish.message.encryption!,
          disclosedAudienceKey: Encoder.bytesToBase64Url(clampedEquivalentBytes),
        },
        signer: Jws.createSigner(alice),
      });
      const swappedAudienceKeyReply = await dwn.processMessage(alice.did, swappedAudienceKeyWrite.message);
      expect(swappedAudienceKeyReply.status.code).toBe(400);
      expect(swappedAudienceKeyReply.status.detail).toContain(DwnErrorCode.RecordsWriteEncryptionMetadataMutationNotAllowed);
    });

    it('should support dataless initial pages, soft-deleted parents, pruned/missing parent classifications, and stored-write repair with absent parent', async () => {
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const editor = await TestDataGenerator.generateDidKeyPersona();
      const ctx = await setupNotebook(alice, { editor });

      // 1. Dataless initial page (204 No Content): valid child admitted, key-substituted child rejected.
      const datalessPage = await buildPageWrite({ alice, ctx, plaintext: Encoder.objectToBytes({ title: 'Dataless' }) });
      const datalessPageReply = await dwn.processMessage(alice.did, datalessPage.write.message);
      expect(datalessPageReply.status.code).toBe(204);

      const childOfDataless = await buildMemberWrite({
        author     : editor,
        ctx,
        modulePath : 'notebook/page/delta',
        moduleRole : 'notebook/editor',
        page       : datalessPage,
        plaintext  : Encoder.stringToBytes('delta under dataless page'),
      });
      expect((await dwn.processMessage(alice.did, childOfDataless.write.message, {
        dataStream: DataStream.fromBytes(childOfDataless.ciphertext),
      })).status.code).toBe(202);

      const otherKey = await X25519.generateKey() as PrivateKeyJwk;
      const otherPublicKey = await X25519.getPublicKey({ key: otherKey }) as PublicKeyJwk;
      const badChildOfDataless = await buildMemberWrite({
        author                  : editor,
        ctx,
        modulePath              : 'notebook/page/delta',
        moduleRole              : 'notebook/editor',
        page                    : datalessPage,
        plaintext               : Encoder.stringToBytes('bad key under dataless'),
        publicAudienceOverrides : {
          keyId     : await Encryption.getKeyId(otherPublicKey),
          publicKey : otherPublicKey,
        },
      });
      const badDatalessReply = await dwn.processMessage(alice.did, badChildOfDataless.write.message, {
        dataStream: DataStream.fromBytes(badChildOfDataless.ciphertext),
      });
      expect(badDatalessReply.status.code).toBe(400);
      expect(badDatalessReply.status.detail).toContain(DwnErrorCode.ModuleAuthorizationEncryptionPublicAudienceKeyIdMismatch);

      // 2. Soft-deleted parent page (prune: false): delayed child referencing retained initial page is admitted.
      const softDeletedPage = await buildPageWrite({ alice, ctx, plaintext: Encoder.objectToBytes({ title: 'Soft Deleted' }) });
      expect((await dwn.processMessage(alice.did, softDeletedPage.write.message, {
        dataStream: DataStream.fromBytes(softDeletedPage.ciphertext),
      })).status.code).toBe(202);
      await Time.minimalSleep();
      const softDelete = await RecordsDelete.create({
        recordId : softDeletedPage.recordId,
        signer   : Jws.createSigner(alice),
      });
      expect((await dwn.processMessage(alice.did, softDelete.message)).status.code).toBe(202);

      const childOfSoftDeleted = await buildMemberWrite({
        author     : editor,
        ctx,
        modulePath : 'notebook/page/delta',
        moduleRole : 'notebook/editor',
        page       : softDeletedPage,
        plaintext  : Encoder.stringToBytes('replicated child after soft delete'),
      });
      expect((await dwn.processMessage(alice.did, childOfSoftDeleted.write.message, {
        dataStream: DataStream.fromBytes(childOfSoftDeleted.ciphertext),
      })).status.code).toBe(202);

      // 3. Missing parent preserves Incomplete classification; pruned parent preserves Superseded classification.
      const reader = new StoreValidationStateReader({ dataStore, messageStore });
      const absentPage = await buildPageWrite({ alice, ctx, plaintext: Encoder.objectToBytes({ title: 'Absent' }) });
      const childOfAbsent = await buildMemberWrite({
        author     : editor,
        ctx,
        modulePath : 'notebook/page/delta',
        moduleRole : 'notebook/editor',
        page       : absentPage,
        plaintext  : Encoder.stringToBytes('child before parent'),
      });
      const missingParentReply = await dwn.processMessage(alice.did, childOfAbsent.write.message, {
        dataStream: DataStream.fromBytes(childOfAbsent.ciphertext),
      });
      expect(missingParentReply.status.code).toBe(400);
      expect(missingParentReply.status.detail).toContain(DwnErrorCode.ModuleAuthorizationParentRecordNotFound);
      expect(await parentRecordPrunedFromReply(alice.did, childOfAbsent.write.message, missingParentReply, reader)).toBe(false);
      expect(replicationApplyResultFromReply(childOfAbsent.write.message, missingParentReply)).toEqual({
        kind    : 'Incomplete',
        missing : [{ module: MODULE_URI, recordId: absentPage.recordId, type: 'Parent' }],
      });

      const prunedPage = await buildPageWrite({ alice, ctx, plaintext: Encoder.objectToBytes({ title: 'Pruned' }) });
      expect((await dwn.processMessage(alice.did, prunedPage.write.message, {
        dataStream: DataStream.fromBytes(prunedPage.ciphertext),
      })).status.code).toBe(202);
      await Time.minimalSleep();
      const pruneDelete = await RecordsDelete.create({
        prune    : true,
        recordId : prunedPage.recordId,
        signer   : Jws.createSigner(alice),
      });
      expect((await dwn.processMessage(alice.did, pruneDelete.message)).status.code).toBe(202);

      const childOfPruned = await buildMemberWrite({
        author     : editor,
        ctx,
        modulePath : 'notebook/page/delta',
        moduleRole : 'notebook/editor',
        page       : prunedPage,
        plaintext  : Encoder.stringToBytes('child of pruned'),
      });
      const prunedReply = await dwn.processMessage(alice.did, childOfPruned.write.message, {
        dataStream: DataStream.fromBytes(childOfPruned.ciphertext),
      });
      expect(prunedReply.status.code).toBe(400);
      expect(prunedReply.status.detail).toContain(DwnErrorCode.ModuleAuthorizationParentRecordNotFound);
      const isPruned = await parentRecordPrunedFromReply(alice.did, childOfPruned.write.message, prunedReply, reader);
      expect(isPruned).toBe(true);
      expect(replicationApplyResultFromReply(childOfPruned.write.message, prunedReply, { parentRecordPruned: isPruned })).toEqual({
        kind: 'Superseded',
      });

      // 4. validateStoredInitialWrite succeeds for a valid member even when its parent is absent
      // (config-owned validation must NEVER read parent records or cause destructive purge on temporary absence).
      await expect(ModuleAuthorization.validateStoredInitialWrite(
        alice.did,
        childOfAbsent.write,
        reader,
      )).resolves.toBeUndefined();

      // And validateStoredInitialWrite DOES reject a stored member missing its required publicAudience wrap
      // or a stored root write authored by a non-tenant.
      const invalidMember = await buildMemberWrite({
        author                  : editor,
        ctx,
        modulePath              : 'notebook/page/delta',
        moduleRole              : 'notebook/editor',
        page                    : absentPage,
        plaintext               : Encoder.stringToBytes('invalid stored member'),
        publicAudienceOverrides : { omit: true },
      });
      await expect(ModuleAuthorization.validateStoredInitialWrite(
        alice.did,
        invalidMember.write,
        reader,
      )).rejects.toThrow(DwnErrorCode.ModuleAuthorizationEncryptionPublicAudienceEntryMissing);

      const nonTenantRoot = await buildPageWrite({
        alice,
        ctx,
        plaintext : Encoder.objectToBytes({ title: 'Non-tenant root' }),
        signer    : editor,
      });
      await expect(ModuleAuthorization.validateStoredInitialWrite(
        alice.did,
        nonTenantRoot.write,
        reader,
      )).rejects.toThrow(DwnErrorCode.ModuleAuthorizationPublicAudienceRootAuthorNotTenant);
    });
  });
}
