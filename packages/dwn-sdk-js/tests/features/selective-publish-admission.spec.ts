import type { DidResolver } from '@enbox/dids';
import type { EventLog } from '../../src/types/subscriptions.js';
import type { Persona } from '../utils/test-data-generator.js';
import type {
  ContextKeyBundle,
  DataEncodedRecordsWriteMessage,
  DataStore,
  DisclosedContextKey,
  EncryptionInput,
  MessageStore,
  ModuleDefinition,
  ResumableTaskStore,
  X25519KeyEncryptionInput,
} from '../../src/index.js';
import type { PrivateKeyJwk, PublicKeyJwk } from '../../src/types/jose-types.js';

import { X25519 } from '@enbox/crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { DidKey, UniversalResolver } from '@enbox/dids';

import { ModuleAction } from '../../src/types/modules-types.js';
import { ModuleAuthorization } from '../../src/core/module-authorization.js';
import { StoreValidationStateReader } from '../../src/core/validation-state-reader.js';
import { TestDataGenerator } from '../utils/test-data-generator.js';
import { TestEventLog } from '../test-event-stream.js';
import { TestStores } from '../test-stores.js';
import { Time } from '../../src/utils/time.js';
import {
  ContentEncryptionAlgorithm,
  CONTEXT_DERIVATION_SCHEME,
  CONTEXT_SEAL_DERIVATION_SCHEME,
  DataStream,
  Dwn,
  DwnErrorCode,
  DwnInterfaceName,
  DwnMethodName,
  Encoder,
  Encryption,
  getRuleSetAtPath,
  Jws,
  KeyAgreementAlgorithm,
  KeyDerivationScheme,
  Message,
  PermissionConditionPublication,
  RecordsDelete,
  RecordsWrite,
  ROLE_AUDIENCE_DERIVATION_SCHEME,
} from '../../src/index.js';
import {
  createAudienceControlWrite,
  grantModulePathWriteAccess,
  installEncryptedModule,
  processControlWrite,
} from '../utils/encryption-control-test-utils.js';

type ContextKeyPair = {
  keyId: string;
  publicKeyJwk: PublicKeyJwk;
  privateKeyJwk: PrivateKeyJwk;
  privateKeyBytes: Uint8Array;
};

async function generateContextKeyPair(): Promise<ContextKeyPair> {
  const generated = await X25519.generateKey();
  const publicKeyJwk: PublicKeyJwk = { kty: 'OKP', crv: 'X25519', x: generated.x! };
  const privateKeyJwk: PrivateKeyJwk = { kty: 'OKP', crv: 'X25519', x: generated.x!, d: generated.d! };
  const keyId = await Encryption.getKeyId(publicKeyJwk);
  const privateKeyBytes = await X25519.privateKeyToBytes({ privateKey: privateKeyJwk });
  return { keyId, publicKeyJwk, privateKeyJwk, privateKeyBytes };
}

async function sealContextKey(input: {
  contextKey: ContextKeyPair;
  definition: ModuleDefinition;
  modulePath: string;
  contextId: string;
}): Promise<ContextKeyBundle> {
  const pathPublicKey = getRuleSetAtPath(input.modulePath, input.definition.structure)!.$keyAgreement!.publicKeyJwk;
  const sealedPrivateKey = await Encryption.wrapContextSeal({
    privateKeyBytes : input.contextKey.privateKeyBytes,
    keyInput        : {
      algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
      derivationScheme : CONTEXT_SEAL_DERIVATION_SCHEME,
      keyId            : await Encryption.getKeyId(pathPublicKey),
      publicKey        : pathPublicKey,
      module           : input.definition.module,
      contextPath      : input.modulePath,
      contextId        : input.contextId,
      contextKeyId     : input.contextKey.keyId,
    },
  });
  return {
    keyId        : input.contextKey.keyId,
    publicKeyJwk : input.contextKey.publicKeyJwk,
    sealedPrivateKey,
  };
}

async function buildEncryptedWrite(input: {
  author: Persona;
  definition: ModuleDefinition;
  modulePath: string;
  data?: Uint8Array;
  dataFormat?: string;
  parentContextId?: string;
  published?: boolean;
  moduleRole?: string;
  delegatedGrant?: DataEncodedRecordsWriteMessage;
  permissionGrantId?: string;
  contextKey?: ContextKeyPair;
  sealModulePathOverride?: string;
  publicKeys?: DisclosedContextKey[];
  contextWraps?: Array<{
    module: string;
    contextPath: string;
    contextId: string;
    contextKey: ContextKeyPair;
    keyIdOverride?: string;
  }>;
  roleAudience?: { rolePath: string; audienceKeyId: string; publicKey: PublicKeyJwk };
  useSelfContextWrap?: ContextKeyPair;
  selfContextWrapKeyIdOverride?: string;
}): Promise<{ recordsWrite: RecordsWrite; dataStream: ReadableStream<Uint8Array>; ciphertext: Uint8Array }> {
  const plaintext = input.data ?? Encoder.stringToBytes('encrypted payload');
  const cek = TestDataGenerator.randomBytes(32);
  const iv = TestDataGenerator.randomBytes(16);
  const ciphertext = await Encryption.encrypt(ContentEncryptionAlgorithm.A256CTR, cek, iv, plaintext);
  const pathPublicKey = getRuleSetAtPath(input.modulePath, input.definition.structure)!.$keyAgreement!.publicKeyJwk;

  const baseKeyInputs: X25519KeyEncryptionInput[] = [{
    algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
    derivationScheme : KeyDerivationScheme.ModulePath,
    keyId            : await Encryption.getKeyId(pathPublicKey),
    publicKey        : pathPublicKey,
  }];

  if (input.roleAudience !== undefined) {
    baseKeyInputs.push({
      algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
      derivationScheme : ROLE_AUDIENCE_DERIVATION_SCHEME,
      module           : input.definition.module,
      rolePath         : input.roleAudience.rolePath,
      keyId            : input.roleAudience.audienceKeyId,
      publicKey        : input.roleAudience.publicKey,
    });
  }

  for (const wrap of input.contextWraps ?? []) {
    baseKeyInputs.push({
      algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
      derivationScheme : CONTEXT_DERIVATION_SCHEME,
      module           : wrap.module,
      contextPath      : wrap.contextPath,
      contextId        : wrap.contextId,
      keyId            : wrap.keyIdOverride ?? wrap.contextKey.keyId,
      publicKey        : wrap.contextKey.publicKeyJwk,
    });
  }

  const createOptions = {
    signer            : Jws.createSigner(input.author),
    data              : ciphertext,
    dataFormat        : input.dataFormat ?? 'text/plain',
    module            : input.definition.module,
    modulePath        : input.modulePath,
    parentContextId   : input.parentContextId,
    published         : input.published,
    moduleRole        : input.moduleRole,
    delegatedGrant    : input.delegatedGrant,
    permissionGrantId : input.permissionGrantId,
  };

  const buildInput = async (recordId: string): Promise<EncryptionInput> => {
    const selfContextId = input.parentContextId ? `${input.parentContextId}/${recordId}` : recordId;
    const keyEncryptionInputs = [...baseKeyInputs];
    if (input.useSelfContextWrap !== undefined) {
      keyEncryptionInputs.push({
        algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
        derivationScheme : CONTEXT_DERIVATION_SCHEME,
        module           : input.definition.module,
        contextPath      : input.modulePath,
        contextId        : selfContextId,
        keyId            : input.selfContextWrapKeyIdOverride ?? input.useSelfContextWrap.keyId,
        publicKey        : input.useSelfContextWrap.publicKeyJwk,
      });
    }

    const sealed = input.contextKey === undefined
      ? undefined
      : await sealContextKey({
        contextKey : input.contextKey,
        definition : input.definition,
        modulePath : input.sealModulePathOverride ?? input.modulePath,
        contextId  : selfContextId,
      });

    return {
      algorithm            : ContentEncryptionAlgorithm.A256CTR,
      key                  : cek,
      initializationVector : iv,
      keyEncryptionInputs,
      ...(sealed === undefined ? {} : { contextKey: sealed }),
      ...(input.publicKeys === undefined ? {} : { publicKeys: input.publicKeys }),
    };
  };

  let recordsWrite: RecordsWrite;
  if (input.contextKey !== undefined || input.useSelfContextWrap !== undefined) {
    const draft = await RecordsWrite.create({ ...createOptions, encryptionInput: await buildInput('placeholder') });
    recordsWrite = await RecordsWrite.create({
      ...createOptions,
      dateCreated      : draft.message.descriptor.dateCreated,
      datePublished    : draft.message.descriptor.datePublished,
      messageTimestamp : draft.message.descriptor.messageTimestamp,
      encryptionInput  : await buildInput(draft.message.recordId),
    });
  } else {
    recordsWrite = await RecordsWrite.create({
      ...createOptions,
      encryptionInput: await buildInput(''),
    });
  }

  return {
    recordsWrite,
    dataStream: DataStream.fromBytes(ciphertext),
    ciphertext,
  };
}

export function testSelectivePublishAdmission(): void {
  describe('Selective publication admission, retained ancestry, immutability & authority', () => {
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

    it('rejects publishable fields on non-publishable encrypted paths and enforces direct $publishable: true lifecycle', async () => {
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const notebook = await installEncryptedModule(dwn, alice, {
        module    : 'https://example.com/modules/notebook',
        published : true,
        types     : {
          privateNote : { dataFormats: ['text/plain'], encryptionRequired: true },
          page        : { dataFormats: ['text/markdown'], encryptionRequired: true },
        },
        structure: {
          privateNote : {},
          page        : { $publishable: true },
        },
      });

      const key = await generateContextKeyPair();
      const publicKeys: DisclosedContextKey[] = [{ keyId: key.keyId, privateKeyJwk: key.privateKeyJwk }];

      // Non-publishable encrypted path rejects published, contextKey, and context wraps.
      const nonPubCases = [
        { opts: { published: true }, code: DwnErrorCode.ModuleAuthorizationEncryptionPublishNotAllowed },
        { opts: { contextKey: key }, code: DwnErrorCode.ModuleAuthorizationEncryptionContextKeyNotAllowed },
        { opts: { useSelfContextWrap: key }, code: DwnErrorCode.ModuleAuthorizationEncryptionContextEntryNotAllowed },
      ];
      for (const testCase of nonPubCases) {
        const write = await buildEncryptedWrite({
          author     : alice,
          definition : notebook,
          modulePath : 'privateNote',
          ...testCase.opts,
        });
        const reply = await dwn.processMessage(alice.did, write.recordsWrite.message, { dataStream: write.dataStream });
        expect(reply.status.code).toBe(400);
        expect(reply.status.detail).toContain(testCase.code);
      }

      // $publishable: true rejects missing contextKey, bad seal keyId, missing/extra publicKeys, and bad context wraps.
      const otherKey = await generateContextKeyPair();
      const directBadCases = [
        { opts: {}, code: DwnErrorCode.ModuleAuthorizationEncryptionContextKeyMissing },
        {
          opts : { contextKey: key, sealModulePathOverride: 'privateNote', useSelfContextWrap: key },
          code : DwnErrorCode.ModuleAuthorizationEncryptionContextKeySealMismatch,
        },
        { opts: { contextKey: key, published: true, useSelfContextWrap: key }, code: DwnErrorCode.ModuleAuthorizationEncryptionPublicKeysMissing },
        { opts: { contextKey: key, publicKeys, useSelfContextWrap: key }, code: DwnErrorCode.ModuleAuthorizationEncryptionPublicKeysNotAllowed },
        { opts: { contextKey: key }, code: DwnErrorCode.ModuleAuthorizationEncryptionContextEntryMissing },
        {
          opts : { contextKey: key, useSelfContextWrap: key, selfContextWrapKeyIdOverride: otherKey.keyId },
          code : DwnErrorCode.ModuleAuthorizationEncryptionContextKeyMismatch,
        },
        {
          opts: {
            contextKey         : key,
            useSelfContextWrap : key,
            contextWraps       : [{ module: notebook.module, contextPath: 'page', contextId: 'extra', contextKey: otherKey }],
          },
          code: DwnErrorCode.ModuleAuthorizationEncryptionContextEntryNotAllowed,
        },
        {
          opts: {
            contextKey   : key,
            contextWraps : [{ module: notebook.module, contextPath: 'privateNote', contextId: 'wrong', contextKey: key }],
          },
          code: DwnErrorCode.ModuleAuthorizationEncryptionContextEntryNotAllowed,
        },
      ];
      for (const testCase of directBadCases) {
        const write = await buildEncryptedWrite({
          author     : alice,
          definition : notebook,
          modulePath : 'page',
          dataFormat : 'text/markdown',
          ...testCase.opts,
        });
        const reply = await dwn.processMessage(alice.did, write.recordsWrite.message, { dataStream: write.dataStream });
        expect(reply.status.code).toBe(400);
        expect(reply.status.detail).toContain(testCase.code);
      }

      // Valid lifecycle: create private -> publish -> withdraw -> reject mutated contextKey.
      const initial = await buildEncryptedWrite({
        author             : alice,
        definition         : notebook,
        modulePath         : 'page',
        dataFormat         : 'text/markdown',
        contextKey         : key,
        useSelfContextWrap : key,
      });
      expect((await dwn.processMessage(alice.did, initial.recordsWrite.message, { dataStream: initial.dataStream })).status.code).toBe(202);

      await Time.minimalSleep();
      const publishedUpdate = await RecordsWrite.createFrom({
        recordsWriteMessage : initial.recordsWrite.message,
        published           : true,
        encryption          : { ...initial.recordsWrite.message.encryption!, publicKeys },
        signer              : Jws.createSigner(alice),
      });
      const publishedReply = await dwn.processMessage(alice.did, publishedUpdate.message, {
        dataStream: DataStream.fromBytes(initial.ciphertext),
      });
      expect(publishedReply.status.code).toBe(202);

      await Time.minimalSleep();
      const { publicKeys: _dropped, ...privateEncryption } = publishedUpdate.message.encryption!;
      const withdrawnUpdate = await RecordsWrite.createFrom({
        recordsWriteMessage : publishedUpdate.message,
        published           : false,
        encryption          : privateEncryption,
        signer              : Jws.createSigner(alice),
      });
      const withdrawnReply = await dwn.processMessage(alice.did, withdrawnUpdate.message, {
        dataStream: DataStream.fromBytes(initial.ciphertext),
      });
      expect(withdrawnReply.status.code).toBe(202);

      await Time.minimalSleep();
      const reSealed = await sealContextKey({
        contextKey : otherKey,
        definition : notebook,
        modulePath : 'page',
        contextId  : initial.recordsWrite.message.contextId,
      });
      const mutatedKeyUpdate = await RecordsWrite.createFrom({
        recordsWriteMessage : withdrawnUpdate.message,
        encryption          : {
          ...privateEncryption,
          contextKey    : reSealed,
          keyEncryption : privateEncryption.keyEncryption.map((entry) =>
            entry.derivationScheme === CONTEXT_DERIVATION_SCHEME ? { ...entry, keyId: otherKey.keyId } : entry
          ),
        },
        signer: Jws.createSigner(alice),
      });
      const mutatedReply = await dwn.processMessage(alice.did, mutatedKeyUpdate.message, { dataStream: DataStream.fromBytes(initial.ciphertext) });
      expect(mutatedReply.status.code).toBe(400);
      expect(mutatedReply.status.detail).toContain(DwnErrorCode.ModuleAuthorizationEncryptionContextKeyImmutable);
    });

    it('enforces author === tenant on $publishable: true paths (direct tenant and authorDelegatedGrant only)', async () => {
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const bob = await TestDataGenerator.generateDidKeyPersona();
      const delegate = await TestDataGenerator.generateDidKeyPersona();

      const files = await installEncryptedModule(dwn, alice, {
        module    : 'https://example.com/modules/files',
        published : true,
        types     : {
          file: { dataFormats: ['application/octet-stream'], encryptionRequired: true },
        },
        structure: {
          file: { $publishable: true },
        },
      });

      const key = await generateContextKeyPair();
      const publicKeys: DisclosedContextKey[] = [{ keyId: key.keyId, privateKeyJwk: key.privateKeyJwk }];

      // Tenant-issued embedded authorDelegatedGrant with publication: Prohibited succeeds for private and rejects published.
      const privateOnlyGrant = await TestDataGenerator.generateGrantCreate({
        author     : alice,
        grantedTo  : delegate,
        delegated  : true,
        conditions : { publication: PermissionConditionPublication.Prohibited },
        scope      : { interface: DwnInterfaceName.Records, method: DwnMethodName.Write, module: files.module, modulePath: 'file' },
      });
      const encodedGrant: DataEncodedRecordsWriteMessage = {
        ...privateOnlyGrant.message,
        encodedData: Encoder.bytesToBase64Url(privateOnlyGrant.dataBytes),
      };

      const delegatedPrivate = await buildEncryptedWrite({
        author             : delegate,
        definition         : files,
        modulePath         : 'file',
        dataFormat         : 'application/octet-stream',
        delegatedGrant     : encodedGrant,
        contextKey         : key,
        useSelfContextWrap : key,
      });
      const delegatedPrivateReply = await dwn.processMessage(alice.did, delegatedPrivate.recordsWrite.message, {
        dataStream: delegatedPrivate.dataStream,
      });
      expect(delegatedPrivateReply.status.code).toBe(202);

      const delegatedPublished = await buildEncryptedWrite({
        author             : delegate,
        definition         : files,
        modulePath         : 'file',
        dataFormat         : 'application/octet-stream',
        delegatedGrant     : encodedGrant,
        published          : true,
        contextKey         : key,
        publicKeys,
        useSelfContextWrap : key,
      });
      const delegatedPublishedReply = await dwn.processMessage(alice.did, delegatedPublished.recordsWrite.message, {
        dataStream: delegatedPublished.dataStream,
      });
      expect(delegatedPublishedReply.status.code).toBe(401);

      // Foreign author with third-party permissionGrantId or ownerSignature is rejected.
      const bobGrantId = await grantModulePathWriteAccess({
        dwn,
        tenant     : alice,
        grantee    : bob,
        module     : files.module,
        modulePath : 'file',
      });
      const bobWrite = await buildEncryptedWrite({
        author             : bob,
        definition         : files,
        modulePath         : 'file',
        dataFormat         : 'application/octet-stream',
        permissionGrantId  : bobGrantId,
        contextKey         : key,
        useSelfContextWrap : key,
      });
      const grantReply = await dwn.processMessage(alice.did, bobWrite.recordsWrite.message, { dataStream: bobWrite.dataStream });
      expect(grantReply.status.code).toBe(401);
      expect(grantReply.status.detail).toContain(DwnErrorCode.ModuleAuthorizationPublishableWriteRequiresTenantAuthor);

      await bobWrite.recordsWrite.signAsOwner(Jws.createSigner(alice));
      const ownerSignedReply = await dwn.processMessage(alice.did, bobWrite.recordsWrite.message, {
        dataStream: DataStream.fromBytes(bobWrite.ciphertext),
      });
      expect(ownerSignedReply.status.code).toBe(401);
      expect(ownerSignedReply.status.detail).toContain(DwnErrorCode.ModuleAuthorizationPublishableWriteRequiresTenantAuthor);
    });

    it('admits collaborator $publishable: inherit children, 2-level ancestry, 204/soft-deleted parents, and classifies pruned higher ancestors', async () => {
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const bob = await TestDataGenerator.generateDidKeyPersona();

      const media = await installEncryptedModule(dwn, alice, {
        module    : 'https://example.com/modules/media-library',
        published : true,
        types     : {
          editor     : { dataFormats: ['application/json'] },
          series     : { dataFormats: ['application/json'], encryptionRequired: true },
          episode    : { dataFormats: ['application/json'], encryptionRequired: true },
          annotation : { dataFormats: ['text/plain'], encryptionRequired: true },
        },
        structure: {
          editor : { $role: true },
          series : {
            $publishable : true,
            $actions     : [{ role: 'editor', can: [ModuleAction.Read] }],
            episode      : {
              $publishable : 'inherit',
              $actions     : [{ role: 'editor', can: [ModuleAction.Create, ModuleAction.Read] }],
              annotation   : {
                $publishable : 'inherit',
                $actions     : [{ role: 'editor', can: [ModuleAction.Create, ModuleAction.Read] }],
              },
            },
          },
        },
      });

      // Grant Bob the `editor` role and publish an audience record for `editor`.
      const roleWrite = await TestDataGenerator.generateRecordsWrite({
        author     : alice,
        recipient  : bob.did,
        module     : media.module,
        modulePath : 'editor',
        dataFormat : 'application/json',
        data       : Encoder.stringToBytes('{}'),
      });
      expect((await dwn.processMessage(alice.did, roleWrite.message, { dataStream: roleWrite.dataStream })).status.code).toBe(202);

      const audience = await createAudienceControlWrite({
        author      : alice,
        module      : media.module,
        rolePath    : 'editor',
        roleRuleSet : getRuleSetAtPath('editor', media.structure)!,
      });
      await processControlWrite(dwn, alice.did, audience);
      const roleAudience = {
        rolePath      : 'editor',
        audienceKeyId : audience.keyId,
        publicKey     : alice.encryptionKeyPair.publicJwk,
      };

      // Alice creates `series` ($publishable: true); Bob creates `episode` and `annotation` ($publishable: 'inherit').
      const seriesKey = await generateContextKeyPair();
      const series = await buildEncryptedWrite({
        author             : alice,
        definition         : media,
        modulePath         : 'series',
        dataFormat         : 'application/json',
        contextKey         : seriesKey,
        useSelfContextWrap : seriesKey,
        roleAudience,
      });
      expect((await dwn.processMessage(alice.did, series.recordsWrite.message, { dataStream: series.dataStream })).status.code).toBe(202);
      const seriesId = series.recordsWrite.message.recordId;

      const episode = await buildEncryptedWrite({
        author          : bob,
        definition      : media,
        modulePath      : 'series/episode',
        dataFormat      : 'application/json',
        parentContextId : seriesId,
        moduleRole      : 'editor',
        contextWraps    : [{ module: media.module, contextPath: 'series', contextId: seriesId, contextKey: seriesKey }],
        roleAudience,
      });
      expect((await dwn.processMessage(alice.did, episode.recordsWrite.message, { dataStream: episode.dataStream })).status.code).toBe(202);
      const episodeContextId = `${seriesId}/${episode.recordsWrite.message.recordId}`;

      // 2-level inherit `annotation` wrapped to `series`'s contextKey succeeds.
      const annotation = await buildEncryptedWrite({
        author          : bob,
        definition      : media,
        modulePath      : 'series/episode/annotation',
        parentContextId : episodeContextId,
        moduleRole      : 'editor',
        contextWraps    : [{ module: media.module, contextPath: 'series', contextId: seriesId, contextKey: seriesKey }],
        roleAudience,
      });
      expect((await dwn.processMessage(alice.did, annotation.recordsWrite.message, { dataStream: annotation.dataStream })).status.code).toBe(202);

      // Inherit rejects published: true, wrong ancestor keyId, and parentless write.
      const wrongKey = await generateContextKeyPair();
      const wrongKeyChild = await buildEncryptedWrite({
        author          : alice,
        definition      : media,
        modulePath      : 'series/episode',
        dataFormat      : 'application/json',
        parentContextId : seriesId,
        contextWraps    : [{ module: media.module, contextPath: 'series', contextId: seriesId, contextKey: wrongKey }],
        roleAudience,
      });
      const wrongKeyReply = await dwn.processMessage(alice.did, wrongKeyChild.recordsWrite.message, { dataStream: wrongKeyChild.dataStream });
      expect(wrongKeyReply.status.code).toBe(400);
      expect(wrongKeyReply.status.detail).toContain(DwnErrorCode.ModuleAuthorizationEncryptionContextKeyMismatch);

      const publishedInherit = await buildEncryptedWrite({
        author          : alice,
        definition      : media,
        modulePath      : 'series/episode',
        dataFormat      : 'application/json',
        parentContextId : seriesId,
        published       : true,
        contextWraps    : [{ module: media.module, contextPath: 'series', contextId: seriesId, contextKey: seriesKey }],
        roleAudience,
      });
      const pubInheritReply = await dwn.processMessage(alice.did, publishedInherit.recordsWrite.message, { dataStream: publishedInherit.dataStream });
      expect(pubInheritReply.status.code).toBe(400);
      expect(pubInheritReply.status.detail).toContain(DwnErrorCode.ModuleAuthorizationEncryptionPublishNotAllowed);

      const parentlessInherit = await buildEncryptedWrite({
        author       : alice,
        definition   : media,
        modulePath   : 'series/episode',
        dataFormat   : 'application/json',
        contextWraps : [{ module: media.module, contextPath: 'series', contextId: seriesId, contextKey: seriesKey }],
        roleAudience,
      });
      const parentlessReply = await dwn.processMessage(alice.did, parentlessInherit.recordsWrite.message, {
        dataStream: parentlessInherit.dataStream,
      });
      expect(parentlessReply.status.code).toBe(400);
      expect(parentlessReply.status.detail).toContain(DwnErrorCode.ModuleAuthorizationParentlessIncorrectModulePath);

      // Soft-delete (prune: false) on `series` still retains initialWrite so a new `episode` is admitted.
      const softDelete = await RecordsDelete.create({
        recordId : seriesId,
        prune    : false,
        signer   : Jws.createSigner(alice),
      });
      expect((await dwn.processMessage(alice.did, softDelete.message)).status.code).toBe(202);

      const childAfterSoftDelete = await buildEncryptedWrite({
        author          : alice,
        definition      : media,
        modulePath      : 'series/episode',
        dataFormat      : 'application/json',
        parentContextId : seriesId,
        contextWraps    : [{ module: media.module, contextPath: 'series', contextId: seriesId, contextKey: seriesKey }],
        roleAudience,
      });
      const softDeleteChildReply = await dwn.processMessage(alice.did, childAfterSoftDelete.recordsWrite.message, {
        dataStream: childAfterSoftDelete.dataStream,
      });
      expect(softDeleteChildReply.status.code).toBe(202);

      // Dataless 204 ancestry stub on a fresh `series2` also admits an inheriting child.
      const series2Key = await generateContextKeyPair();
      const series2 = await buildEncryptedWrite({
        author             : alice,
        definition         : media,
        modulePath         : 'series',
        dataFormat         : 'application/json',
        contextKey         : series2Key,
        useSelfContextWrap : series2Key,
        roleAudience,
      });
      const stubReply = await dwn.processMessage(alice.did, series2.recordsWrite.message);
      expect(stubReply.status.code).toBe(204);
      const series2Id = series2.recordsWrite.message.recordId;

      const episodeUnderStub = await buildEncryptedWrite({
        author          : alice,
        definition      : media,
        modulePath      : 'series/episode',
        dataFormat      : 'application/json',
        parentContextId : series2Id,
        contextWraps    : [{ module: media.module, contextPath: 'series', contextId: series2Id, contextKey: series2Key }],
        roleAudience,
      });
      const stubChildReply = await dwn.processMessage(alice.did, episodeUnderStub.recordsWrite.message, {
        dataStream: episodeUnderStub.dataStream,
      });
      expect(stubChildReply.status.code).toBe(202);

      // Removing only the higher ancestor `series2` (while `episodeUnderStub` remains) hits
      // `verifyPublishableAncestorKeyBindingIfNeeded` and classifies an incoming `annotation` as Incomplete.
      await messageStore.delete(alice.did, await Message.getCid(series2.recordsWrite.message));
      const orphanAnnotation = await buildEncryptedWrite({
        author          : alice,
        definition      : media,
        modulePath      : 'series/episode/annotation',
        parentContextId : `${series2Id}/${episodeUnderStub.recordsWrite.message.recordId}`,
        contextWraps    : [{ module: media.module, contextPath: 'series', contextId: series2Id, contextKey: series2Key }],
        roleAudience,
      });
      const missingGrandparentResult = await dwn.applyReplicatedMessage(alice.did, orphanAnnotation.recordsWrite.message, {
        dataStream: orphanAnnotation.dataStream,
      });
      expect(missingGrandparentResult).toEqual({
        kind    : 'Incomplete',
        missing : [{ type: 'Ancestor', recordId: series2Id, module: media.module }],
      });

      // validateStoredInitialWrite never purges a valid stored inherit record when ancestors are absent.
      const storedReader = new StoreValidationStateReader({ messageStore, dataStore });
      const pruneSeries = await RecordsDelete.create({ recordId: seriesId, prune: true, signer: Jws.createSigner(alice) });
      expect((await dwn.processMessage(alice.did, pruneSeries.message)).status.code).toBe(202);
      await expect(
        ModuleAuthorization.validateStoredInitialWrite(alice.did, annotation.recordsWrite, storedReader)
      ).resolves.toBeUndefined();

      // Reordered delivery after pruning `series` classifies `annotation` as Superseded; genuinely absent classifies as Incomplete.
      const lateAnnotation = await buildEncryptedWrite({
        author          : alice,
        definition      : media,
        modulePath      : 'series/episode/annotation',
        parentContextId : episodeContextId,
        contextWraps    : [{ module: media.module, contextPath: 'series', contextId: seriesId, contextKey: seriesKey }],
        roleAudience,
      });
      const supersededResult = await dwn.applyReplicatedMessage(alice.did, lateAnnotation.recordsWrite.message, {
        dataStream: lateAnnotation.dataStream,
      });
      expect(supersededResult).toEqual({ kind: 'Superseded' });

      const unstoredSeries = await buildEncryptedWrite({
        author             : alice,
        definition         : media,
        modulePath         : 'series',
        dataFormat         : 'application/json',
        contextKey         : seriesKey,
        useSelfContextWrap : seriesKey,
        roleAudience,
      });
      const unstoredSeriesId = unstoredSeries.recordsWrite.message.recordId;
      const unstoredEpisode = await buildEncryptedWrite({
        author          : alice,
        definition      : media,
        modulePath      : 'series/episode',
        dataFormat      : 'application/json',
        parentContextId : unstoredSeriesId,
        contextWraps    : [{ module: media.module, contextPath: 'series', contextId: unstoredSeriesId, contextKey: seriesKey }],
        roleAudience,
      });
      const missingAnnotation = await buildEncryptedWrite({
        author          : alice,
        definition      : media,
        modulePath      : 'series/episode/annotation',
        parentContextId : `${unstoredSeriesId}/${unstoredEpisode.recordsWrite.message.recordId}`,
        contextWraps    : [{ module: media.module, contextPath: 'series', contextId: unstoredSeriesId, contextKey: seriesKey }],
        roleAudience,
      });
      const incompleteResult = await dwn.applyReplicatedMessage(alice.did, missingAnnotation.recordsWrite.message, {
        dataStream: missingAnnotation.dataStream,
      });
      expect(incompleteResult.kind).toBe('Incomplete');
    });
  });
}
